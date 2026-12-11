/**
 * P3-b / P0-06：F15 启动状态判定（六态；四态是老投影）。
 *
 * 规范来源：08 §5.2 第 1 步「检测已有数据及迁移版本」；10 §5.8「启动时发现主库损坏或迁移不完整：
 * 保护现状（禁止自动清库/创建空库冒充旧库）、进入恢复安全模式、检查 journal 和最近已验证代次」。
 *
 * **本文件是本 WP 最重要的安全闸门**：`mayInitializeEmptyDatabase` 只在「首次安装」为 true。
 * P0-06（fix-D）起这句话有了更硬的形式 —— 判定不再只输出四态，而是输出 `bootStates.ts` 的六态，
 * 把「确认全新装 / 有旧库可迁移 / 有旧库不可读 / 无法确认」拆成四个互不相同的态，并让「建空库」
 * 这条路只挂在 `confirmed-fresh` 上。老四态里 `state-unknown` 同时罩着「journal 坏了」和
 * 「旧库根本没探到」，而后者正是被误判成首次安装、把一个空库顶到老用户脸上的那一条路。
 *
 * 判定是纯函数：所有事实（状态文件、journal、存储元数据、旧库概况、已验证快照）都由调用方读好传进来。
 */
import {
  BOOT_STATE_POLICY,
  legacyStateOf,
  probeIsInconclusive,
  probeSaysLegacyAbsent,
  probeSaysLegacyReadable,
  type BootState,
  type LegacyProbeStatus,
} from './bootStates.js'
import { SAFE_MODE_REASONS } from './safeModeReasons.js'
import type { JournalRead } from './journal.js'
import { interruptedAttempt, lastAttempt } from './journal.js'
import type { StorageWitness } from './ports.js'
import type { StateRead } from './state.js'
import { MIGRATION_REASONS, reconcileJournalAndWitness } from './state.js'
import {
  SUPPORTED_SOURCE_VERSIONS,
  TARGET_SCHEMA_VERSION,
  type LaunchDecision,
  type RecoveryOption,
} from './types.js'

/** 本文件私有的 reason 码（与保护层的 SAFE_MODE_REASONS 互补，不重复它的字面量）。 */
export const LAUNCH_REASONS = {
  /** 状态文件读不懂（校验和对不上 / 结构不合法 / 不是 JSON）。 */
  stateFileCorrupt: 'state-file-corrupt',
  /** 旧库读不了：不能断言「没有旧数据」，因此不能当首次安装。 */
  sourceUnreadable: 'legacy-store-unreadable',
  /** 旧库版本不在支持范围内（08 §5.2：未知版本必须失败关闭，不许硬迁）。 */
  sourceVersionUnsupported: 'legacy-store-version-unsupported',
  /** 旧库存在且可读但一条记录都没有：**仍然是旧库**，必须走迁移，不许建空库。 */
  sourcePresentButEmpty: 'legacy-store-present-but-empty',
  /** 没有已提交的目标、旧库也没有数据，但 journal 里有历史尝试：说明曾经动过数据，不许当首次安装。 */
  emptySourceWithHistory: 'empty-legacy-store-with-migration-history',
} as const

/**
 * 旧库概况（由 SourcePort 读出）。`recordCount` = 旧库业务记录总数（会话+消息+原件+素材…）。
 *
 * `probe` 是 P0-06 新增的**探测结论**：`available`/`recordCount` 只回答「我们相信什么」，
 * `probe` 回答「我们到底探到过什么」。缺省（undefined）表示老端口只给了前两个字段，
 * 此时按老口径处理（那是历史调用方：`src/services/chat/db.ts` 的只读探针，它打开失败会
 * 直接给 `available:false`，不会谎报 0 条）。
 */
export type SourceSnapshot = {
  readonly available: boolean
  readonly version?: number
  readonly recordCount: number
  readonly unavailableReason?: string
  /**
   * 探测结论。`capability-blocked` / `probe-failed` / `not-probed` 一律流向 `unknown`
   * （禁止建空库）；只有 `not-found` 能支撑 `confirmed-fresh`。
   */
  readonly probe?: LegacyProbeStatus
}

export type LaunchInput = {
  readonly state: StateRead
  readonly journal: JournalRead
  readonly witness: StorageWitness
  readonly source: SourceSnapshot
  /** 已验证可恢复的快照 id（新→旧）；只用于给出恢复路径，不参与状态判定。 */
  readonly verifiedSnapshots?: readonly string[]
}

/**
 * F15 四分类 + 一项稳态（**历史投影**，`decision.state` 就是从这里来的）。
 * 行序即老口径的判定优先级说明；六态规范矩阵在 `bootStates.ts` 的 `BOOT_STATE_POLICY`。
 */
export const STATE_MATRIX = [
  { state: 'fresh-install', action: 'initialize', mayInitializeEmptyDatabase: true, spec: '08 §5.2 第 1 步：无旧数据、无历史尝试' },
  { state: 'legacy-data-found', action: 'migrate', mayInitializeEmptyDatabase: false, spec: '08 §5.2 第 1 步：有旧数据、目标未提交' },
  { state: 'state-unknown', action: 'refuse', mayInitializeEmptyDatabase: false, spec: '10 §5.8：见证读不懂/读不了/互相矛盾 → 拒启动' },
  { state: 'migration-failed', action: 'resume', mayInitializeEmptyDatabase: false, spec: '08 §5.2 第 5 步：上次没走完 → 重试或恢复，不清库' },
  { state: 'migrated', action: 'open', mayInitializeEmptyDatabase: false, spec: '稳态（不属于 F15 四分类）：已提交且三方一致' },
] as const

/**
 * 拒启动：`legacy-unreadable`（有旧库但读不了/版本不认识）与 `unknown`（说不清）共用一条路径。
 * 两者都必须落只读恢复入口，且都不许建空库 —— 但它们**不是同一件事**，所以 `bootState` 分开写，
 * 上报原因也分开（用户与支持要能区分「库坏了」和「我们没探到」）。
 */
const refused = (
  bootState: Extract<BootState, 'legacy-unreadable' | 'unknown'>,
  reasons: readonly string[],
  snapshots: readonly string[],
): LaunchDecision => ({
  bootState,
  state: legacyStateOf(bootState),
  action: 'refuse',
  mayInitializeEmptyDatabase: false,
  mayClearExistingData: false,
  reasons,
  recovery: { readOnly: true, options: recoveryOptions(snapshots, ['restore-verified-snapshot', 'read-only-mode']) },
})

/**
 * 有已验证快照才给「从快照恢复」这条路；没有就不画饼（10 §5.9 DS05/DS10：无证据不得自称可恢复）。
 * 「导出并联系支持」不是能力声明而是兜底建议，永远给。
 */
const recoveryOptions = (
  snapshots: readonly string[],
  wanted: readonly RecoveryOption[],
): readonly RecoveryOption[] => {
  const available = new Set<RecoveryOption>([...wanted, 'export-and-contact-support'])
  if (snapshots.length === 0) {
    available.delete('restore-verified-snapshot')
  }
  return ['restore-verified-snapshot', 'retry-migration', 'read-only-mode', 'export-and-contact-support'].filter((option) =>
    available.has(option as RecoveryOption),
  ) as RecoveryOption[]
}

/** `confirmed-fresh` / `legacy-readable` / `migrated`：继续启动，字段取自规范矩阵，不各自拼。 */
const allowed = (
  bootState: Extract<BootState, 'confirmed-fresh' | 'legacy-readable'> | 'migrated',
  reasons: readonly string[],
): LaunchDecision => {
  const policy = BOOT_STATE_POLICY[bootState]
  return {
    bootState,
    state: policy.legacyState,
    action: policy.action,
    mayInitializeEmptyDatabase: policy.mayInitializeEmptyDatabase,
    mayClearExistingData: false,
    reasons,
    recovery: { readOnly: false, options: [] },
  }
}

/**
 * 可续作：`migration-incomplete`（未写完/上次失败）与 `migration-verify-failed`（校验没过）。
 * 两者的共同点是**数据原样、可重试**；区别在于后者绝不许切换（矩阵里 `maySwitchToTarget:false`），
 * 且不走自动重跑 —— 重试必须是用户显式动作，否则会拿保护点去换一次「也许这次能过」。
 */
const resumable = (
  bootState: Extract<BootState, 'migration-incomplete' | 'migration-verify-failed'>,
  reasons: readonly string[],
  snapshots: readonly string[],
): LaunchDecision => ({
  bootState,
  state: legacyStateOf(bootState),
  action: BOOT_STATE_POLICY[bootState].action,
  mayInitializeEmptyDatabase: false,
  mayClearExistingData: false,
  reasons,
  recovery: { readOnly: false, options: recoveryOptions(snapshots, ['retry-migration', 'restore-verified-snapshot']) },
})

/**
 * 六态判定。优先级刻意把「读不懂/读不了/说不清」放在最前 —— 那些情况下任何后续结论都不可信。
 *
 * 1. 状态文件损坏 → `unknown`（拒启动）。**比参考实现更严**：远端在「状态文件损坏 + 元数据未提交」
 *    时当 idle 放行，本分支无法证实损坏原因（该缺陷未复现），因此一律拒启动、保留损坏文件。
 * 2. journal 损坏 → `unknown`（拒启动）。
 * 3. 存储元数据读不了 → `unknown`（拒启动）：读不了 ≠ 没提交。
 * 4. **旧库探测说不清** → `unknown`（拒启动）：探测失败 / 没探测 / 环境没有探测能力。
 *    这一条是 P0-06 的重点：`unknown` 绝不许滑到 `confirmed-fresh` 去建空库。
 * 5. 旧库读不了 / 版本读不出来 → `legacy-unreadable`（拒启动 + 只读）：不能断言「首次安装」。
 * 6. 三方（journal / 状态文件 / 元数据）不一致 → `unknown`（拒启动）；
 *    唯一例外是「上次尝试没写完结局」这种可直接重跑的不一致 → 落到第 8 条。
 * 7. 旧库版本不在 v12–v15 → `legacy-unreadable`（拒启动）。08 §5.2「未知版本」必须失败关闭。
 * 8. 已提交且一致 → `migrated`（正常启动）。
 * 9. 上次尝试未完成 → `migration-incomplete`；上次明确失败 → `migration-verify-failed`
 *    （校验没过）或 `migration-incomplete`（其它失败）。两者都不清库。
 * 10. 旧库有数据 → `legacy-readable`（迁移）。
 * 11. 旧库探测明确「存在且可读」但 0 条记录 → 仍是 `legacy-readable`（迁移空库，不建空库）。
 * 12. 旧库确认不存在（探测 `not-found`，或老端口没提供探测）× 无任何历史尝试 → `confirmed-fresh`
 *     （**唯一**允许建空库的分支）。
 * 13. 其余（旧库空但有历史痕迹 / 有状态文件没 journal）→ `unknown`（拒启动）。
 */
export const classifyLaunch = (input: LaunchInput): LaunchDecision => {
  const { state, journal, witness, source } = input
  const snapshots = input.verifiedSnapshots ?? []
  const metaCommitted = typeof witness.committedAt === 'string' && witness.committedAt.length > 0
  const probe = source.probe

  // 1. 状态文件损坏
  if (state.kind === 'corrupt') {
    return refused(
      'unknown',
      metaCommitted ? [SAFE_MODE_REASONS.stateCorruptMetaCommitted] : [LAUNCH_REASONS.stateFileCorrupt],
      snapshots,
    )
  }
  // 2. journal 损坏
  if (journal.kind === 'corrupt') {
    return refused('unknown', [MIGRATION_REASONS.journalCorrupt], snapshots)
  }
  // 3. 存储元数据读不了
  if (witness.unavailable === true) {
    return refused('unknown', [MIGRATION_REASONS.storageUnreadable], snapshots)
  }
  // 4. 旧库探测说不清：失败 / 未探测 / 没有探测能力 → unknown，**不许当 fresh**
  if (probeIsInconclusive(probe)) {
    const detail = source.unavailableReason === undefined ? '' : `:${source.unavailableReason}`
    return refused('unknown', [`legacy-probe-inconclusive:${String(probe)}${detail}`], snapshots)
  }
  // 5. 旧库读不了 / 版本读不出来 → legacy-unreadable（存在但不可用，不是「没有」）
  if (!source.available || probe === 'unreadable') {
    return refused('legacy-unreadable', [LAUNCH_REASONS.sourceUnreadable], snapshots)
  }
  if (probe === 'version-unknown') {
    return refused('legacy-unreadable', [LAUNCH_REASONS.sourceVersionUnsupported], snapshots)
  }
  // 6. 三方一致性
  const consistency = reconcileJournalAndWitness({ journal, state, witness })
  const last = journal.kind === 'ok' ? lastAttempt(journal.journal) : undefined
  const unfinished = journal.kind === 'ok' ? interruptedAttempt(journal.journal) : undefined
  const failedLast = last !== undefined && last.outcome === 'failed'
  if (!consistency.consistent && !(consistency.resumable && (unfinished !== undefined || failedLast))) {
    return refused('unknown', consistency.reasons, snapshots)
  }
  // 7. 旧库版本
  if (source.version !== undefined && !SUPPORTED_SOURCE_VERSIONS.includes(source.version)) {
    return refused('legacy-unreadable', [LAUNCH_REASONS.sourceVersionUnsupported], snapshots)
  }
  // 8. 已提交且一致
  if (metaCommitted || witness.hasData === true) {
    const committedByBook = last !== undefined && last.outcome === 'succeeded' && last.phase === 'committed'
    if (committedByBook || journal.kind === 'absent') {
      return allowed('migrated', [])
    }
  }
  // 9. 上次没写完 → 按 journal 续作
  if (unfinished !== undefined) {
    return resumable('migration-incomplete', [MIGRATION_REASONS.journalUnfinished], snapshots)
  }
  if (failedLast && last !== undefined) {
    const code = last.failure?.code ?? 'unknown'
    // 校验没过是另一档：保护点与旧库都要留着，不许切换（08 §5.2 第 5 步 / 10 DS02）。
    const verifyFailed = code === 'verify-failed' || last.phase === 'verifying'
    return resumable(verifyFailed ? 'migration-verify-failed' : 'migration-incomplete', [`migration-failed:${code}`], snapshots)
  }
  // 10. 旧库有数据、目标未提交 → 迁移
  if (source.recordCount > 0) {
    return allowed('legacy-readable', [])
  }
  // 11. 探测明确「旧库存在且可读」但 0 条记录：仍然是旧库，不许建空库冒充它
  if (probeSaysLegacyReadable(probe)) {
    return allowed('legacy-readable', [LAUNCH_REASONS.sourcePresentButEmpty])
  }
  // 12. 旧库确认不存在 × 无任何历史尝试 → 唯一允许建空库的分支
  if (journal.kind === 'absent' && state.kind === 'absent' && (probe === undefined || probeSaysLegacyAbsent(probe))) {
    return allowed('confirmed-fresh', [])
  }
  // 13. 旧库空但有历史痕迹 → 曾经动过数据，不能当新装
  return refused('unknown', [LAUNCH_REASONS.emptySourceWithHistory], snapshots)
}

/** 供诊断/报告用：把判定压成一行（不含用户内容，只含状态与原因码，符合 10 §5.9 DS10 的脱敏要求）。 */
export const describeLaunchDecision = (decision: LaunchDecision): string =>
  `${decision.bootState ?? 'unclassified'}/${decision.state}/${decision.action} init=${decision.mayInitializeEmptyDatabase} clear=${decision.mayClearExistingData} reasons=${decision.reasons.join(',') || '-'}`

/** 目标 schema 版本（journal 的 toVersion 用它，避免各处写 15）。 */
export const MIGRATION_TARGET_VERSION = TARGET_SCHEMA_VERSION
