/**
 * S07 / L3：自动备份调度的**生产版策略与状态机**（`BackupSchedulerPort` 的 core 侧）。
 *
 * 这一层回答四件事，且只用注入的端口（本文件零 IO、不读时钟、不注册真定时器）：
 *   1. **什么时候该备份**：活跃期间**真的有新写入**才触发，否则不备份；
 *   2. **多久一次**：约每 3 小时一个触发窗口（`BACKUP_INTERVAL_MS`）；
 *   3. **留多久**：每日点 7 天、每周点 4 周、升级前保护点至少 30 天，最后有效点强制保留；
 *   4. **怎么如实汇报**：最近成功时间 / 失败 / 过期 / 错过窗口各自有字段，拿不到证据就是 null。
 *
 * ── 两条必须写在代码里的诚实 ────────────────────────────────────────────────────
 *
 * (A) **调度间隔不是 RPO 证据。** 「每 3 小时调度一次」说的是**尝试**的频率，不是「最坏情况会丢
 *     多少数据」。真实 RPO 取决于：应用活着吗、有没有新写入、上次尝试成功了吗、写盘确认到哪一条。
 *     所以 {@link backupSchedulerStatus} 只说 `lastSuccessAt` / `coveredWriteSeq` / `missed`，
 *     并显式带 `rpoEvidence: 'not-evidence'` —— 任何界面拿它去宣称「RPO ≤ 3 小时」都是在撒谎。
 *
 * (B) **系统不保证进程被杀后仍定时执行。** 移动端 / WebView 被系统回收、用户强杀、设备关机之后，
 *     定时器不会补跑。所以「没备份」这件事**必须能在下次启动时被测出来并如实报告**：
 *     {@link detectMissedWindows} 拿 `now` 与 `lastSuccessAt` 比，报出错过了几个窗口。
 *     它不猜「应该已经备份过」，也不把「调度器在跑」当成「备份是新的」。
 *
 * 保留策略与 `policy/restoreRetention.ts` 的分工：那一份管**快照代**（generation / 依赖 / 配额字节），
 * 是恢复链路的最后一道；这一份管**调度产出的备份点**（tier / 窗口期），是日常清理的口径。
 * 两者都遵守同一条底线：**最后一个有效点永不淘汰**。
 */

/** 约每 3 小时一个触发窗口（产品口径；这里只定义窗口长度，不代表 RPO，见模块头 (A)）。 */
export const BACKUP_INTERVAL_MS = 3 * 60 * 60 * 1000
/** 每日点保留 7 天。 */
export const DAILY_RETENTION_MS = 7 * 24 * 60 * 60 * 1000
/** 每周点保留 4 周。 */
export const WEEKLY_RETENTION_MS = 4 * 7 * 24 * 60 * 60 * 1000
/** 升级前保护点至少保留 30 天。 */
export const PRE_UPGRADE_RETENTION_MS = 30 * 24 * 60 * 60 * 1000

const DAY_MS = 24 * 60 * 60 * 1000
const WEEK_MS = 7 * DAY_MS

/** 备份点的种类：由谁触发，决定它受哪条保留规则管。 */
export type BackupPointTier = 'auto' | 'daily' | 'weekly' | 'pre-upgrade' | 'manual'

export type ScheduledBackupPoint = {
  readonly backupId: string
  /** 毫秒时间戳；时间不可用（NaN / 缺失）= 不占任何保护名额。 */
  readonly createdAt: number | null
  readonly tier: BackupPointTier
  /** 逐对象校验通过（读得回来）。未验证的点不能占保护名额，也不能被当成「有备份」。 */
  readonly verified: boolean
  /** 有实际内容；空备份不是备份。缺省按 true。 */
  readonly nonEmpty?: boolean
  /** 用户 / 恢复目标显式保护：永不淘汰。 */
  readonly protected?: boolean
}

const isUsableTime = (value: number | null | undefined): value is number =>
  typeof value === 'number' && Number.isFinite(value)

const isNonNegInt = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0

// ───────────────────────────────────────── 触发判定

/**
 * 触发判定用的**事实**（全部由装配层从证据端口取，本模块不自己找）。
 * 关键的一条是 `durableWriteSeq`：只有「操作日志里已确认落盘的写入序号」前进过，才算有真实数据变更。
 * 没有它就只能靠「距离上次多久」来触发 —— 那会在用户什么都没写的夜里反复备份同一份数据，
 * 也会在用户狂写的时候因为「还没到点」而漏掉。
 */
export type SchedulerFacts = {
  readonly now: number
  /** 应用是否在前台 / 活跃期。后台不算（后台不一定还能写盘）。 */
  readonly appActive: boolean
  /** 当前已确认落盘的最后写入序号（来自 L2 操作日志）。 */
  readonly durableWriteSeq: number
  /** 上次**成功且已验证**的备份时间；从未成功过 = null。 */
  readonly lastSuccessAt: number | null
  /** 上次成功备份覆盖到的写入序号；从未成功过 = null。 */
  readonly lastSuccessWriteSeq: number | null
  /** 上次**尝试**时间（成功或失败都算），用于界面展示「刚试过」。 */
  readonly lastAttemptAt: number | null
  readonly intervalMs?: number
}

export type TriggerReason =
  | 'first-backup'
  | 'new-writes-due'
  | 'no-new-writes'
  | 'interval-not-elapsed'
  | 'app-inactive'
  | 'already-running'
  | 'state-unreadable'
  | 'clock-unusable'

export type TriggerDecision = {
  readonly trigger: boolean
  readonly reason: TriggerReason
  readonly detail: string
  /** 触发时间（`trigger: false` 时为 null）。 */
  readonly at: number | null
  /** 这次备份将覆盖到的写入序号（`trigger: false` 时为 null）。 */
  readonly coveredWriteSeq: number | null
}

/**
 * 要不要备份：`活跃 && 有新写入 && (从未成功过 || 距上次成功 >= 一个窗口)`。
 *
 * 四条否定的理由各不相同，故意分开记：界面与日志要能回答「为什么现在没备份」，
 * 而不是一句「还没到点」把「其实一直在写但调度器卡住了」也盖过去。
 */
export const decideBackupTrigger = (facts: SchedulerFacts): TriggerDecision => {
  const off = (reason: TriggerReason, detail: string): TriggerDecision => ({
    trigger: false,
    reason,
    detail,
    at: null,
    coveredWriteSeq: null,
  })
  if (!isUsableTime(facts?.now)) {
    return off('clock-unusable', '时钟不可用：不触发（也不拿一个猜出来的时间记成功）')
  }
  if (!isNonNegInt(facts.durableWriteSeq)) {
    return off('state-unreadable', '读不到已确认落盘的写入序号：不触发（不知道有没有新数据）')
  }
  if (facts.appActive !== true) {
    return off('app-inactive', '应用不在活跃期：不触发（后台不保证还能写盘，也不该偷偷占带宽）')
  }
  if (facts.durableWriteSeq < 1) {
    // 一条已确认落盘的写入都没有 = 没有数据可备份。这里不触发，也不「先备份一份空的」。
    return off('no-new-writes', '活跃期内还没有任何已确认落盘的写入：不触发（没有数据可备份）')
  }
  const interval = isNonNegInt(facts.intervalMs) && facts.intervalMs > 0 ? facts.intervalMs : BACKUP_INTERVAL_MS
  const covered = facts.lastSuccessWriteSeq
  if (isNonNegInt(covered) && facts.durableWriteSeq <= covered) {
    return off('no-new-writes', `活跃期内没有新写入（已覆盖到第 ${covered} 条）：不触发`)
  }
  if (facts.lastSuccessAt === null) {
    return { trigger: true, reason: 'first-backup', detail: '还没有任何一次成功备份，而现在有真实写入：立即做第一次', at: facts.now, coveredWriteSeq: facts.durableWriteSeq }
  }
  if (!isUsableTime(facts.lastSuccessAt)) {
    return off('state-unreadable', '上次成功备份的时间戳损坏：不据此触发（先让状态如实）')
  }
  const elapsed = facts.now - facts.lastSuccessAt
  if (elapsed < interval) {
    return off('interval-not-elapsed', `距上次成功备份 ${Math.max(0, Math.round(elapsed / 1000))}s < 窗口 ${Math.round(interval / 1000)}s：不触发`)
  }
  return {
    trigger: true,
    reason: 'new-writes-due',
    detail: `活跃期内有新写入（已覆盖到第 ${covered ?? 0} 条，当前第 ${facts.durableWriteSeq} 条）且已过 ${Math.round(elapsed / 60000)} 分钟：触发`,
    at: facts.now,
    coveredWriteSeq: facts.durableWriteSeq,
  }
}

// ───────────────────────────────────────── 错过窗口

export type MissedWindowReport = {
  readonly missed: boolean
  /** 错过几个触发窗口（至少 1；`missed: false` 时为 0）。 */
  readonly windows: number
  /** 已逾期多久（毫秒）。 */
  readonly overdueMs: number
  /** 距上次成功备份多久（从未成功过 = null）。 */
  readonly sinceSuccessMs: number | null
  readonly basis: 'never-succeeded' | 'measured' | 'clock-unusable'
  /** **固定**为 `not-evidence`：调度间隔不是 RPO 达标证据（见模块头 (A)）。 */
  readonly rpoEvidence: 'not-evidence'
  readonly detail: string
}

/**
 * 「是不是错过了备份窗口」。
 *
 * 为什么必须有它：进程被杀 / 系统回收之后定时器不会补跑，而 `lastSuccessAt` 会一直停在昨天。
 * 如果状态页只显示「自动备份已开启」，用户会以为数据是新的。这里把差值算出来、如实报「错过 N 个窗口」。
 *
 * `toleranceMs` 缺省等于一个窗口：允许一个周期的抖动（前台调度延迟、设备刚唤醒），
 * 超过就是真的逾期。**不把「从未成功过」说成「错过」** —— 那是另一件事（`basis: 'never-succeeded'`），
 * 也是另一种用户动作（去做第一次备份），混成一句话会让人不知道该干什么。
 */
export const detectMissedWindows = (input: {
  readonly now: number
  readonly lastSuccessAt: number | null
  readonly intervalMs?: number
  readonly toleranceMs?: number
}): MissedWindowReport => {
  const interval = isNonNegInt(input?.intervalMs) && input.intervalMs > 0 ? input.intervalMs : BACKUP_INTERVAL_MS
  const tolerance = isNonNegInt(input?.toleranceMs) ? input.toleranceMs : interval
  const unreadable = (detail: string): MissedWindowReport => ({
    missed: false,
    windows: 0,
    overdueMs: 0,
    sinceSuccessMs: null,
    basis: 'clock-unusable',
    rpoEvidence: 'not-evidence',
    detail,
  })
  if (!isUsableTime(input?.now)) {
    return unreadable('时钟不可用：无法判断是否错过窗口（不猜成「没超期」）')
  }
  if (input.lastSuccessAt === null) {
    return {
      missed: false,
      windows: 0,
      overdueMs: 0,
      sinceSuccessMs: null,
      basis: 'never-succeeded',
      rpoEvidence: 'not-evidence',
      detail: '还没有任何一次成功备份：这不是「错过窗口」，是从未开始',
    }
  }
  if (!isUsableTime(input.lastSuccessAt)) {
    return unreadable('上次成功备份的时间戳损坏：无法判断是否错过窗口')
  }
  const since = input.now - input.lastSuccessAt
  const dueAt = input.lastSuccessAt + interval
  const overdue = input.now - dueAt
  if (overdue > tolerance) {
    const windows = Math.max(1, Math.floor(overdue / interval))
    return {
      missed: true,
      windows,
      overdueMs: overdue,
      sinceSuccessMs: since,
      basis: 'measured',
      rpoEvidence: 'not-evidence',
      detail: `已错过 ${windows} 个备份窗口：上次成功在 ${Math.round(since / 60000)} 分钟前（逾期 ${Math.round(overdue / 60000)} 分钟）`,
    }
  }
  return {
    missed: false,
    windows: 0,
    overdueMs: Math.max(0, overdue),
    sinceSuccessMs: since,
    basis: 'measured',
    rpoEvidence: 'not-evidence',
    detail: `在窗口内：距上次成功备份 ${Math.max(0, Math.round(since / 60000))} 分钟`,
  }
}

// ───────────────────────────────────────── 保留策略（分档）

export type ScheduledRetentionPlan = {
  /** 保留的 id（新→旧）。 */
  readonly keep: string[]
  /** 淘汰的 id（旧→新）。 */
  readonly drop: string[]
  /** 每个 id 的判定依据（机器可读代码，见文件内注释）。 */
  readonly reasons: Record<string, string[]>
  /** 被强制保留的最后一个有效点（没有有效点 = null）。 */
  readonly lastValidPointId: string | null
}

/**
 * reasons 里会出现的代码：
 *
 * | 代码 | 含义 |
 * |---|---|
 * | `protected` | 调用方显式保护（用户锁定 / 恢复目标）：永不淘汰 |
 * | `last-valid-point` | 最后一个校验通过且有内容的点：永不淘汰（删了就没有可用恢复了） |
 * | `pre-upgrade-protected` | 升级前保护点，在 30 天窗口内：保留 |
 * | `daily-newest-of-day` | 7 天窗口内、当天最新的一个点：保留 |
 * | `weekly-newest-of-week` | 4 周窗口内、当周最新的一个点：保留 |
 * | `recent-manual` | 手动 / 自动桶里的最近若干份：保留 |
 * | `same-day` / `same-week` | 同一天 / 同一周已经有更新的一份被保留：这一份淘汰 |
 * | `daily-window-expired` / `weekly-window-expired` / `pre-upgrade-window-expired` | 超出该档窗口期且未被其它规则命中：淘汰 |
 * | `unverified` | 校验没过：不占保护名额（也不许被当成「有备份」） |
 * | `timestamp-unusable` | 时间戳损坏：不占最新位，优先淘汰 |
 */
export const planScheduledRetention = (input: {
  readonly points: readonly ScheduledBackupPoint[]
  readonly now: number
  readonly dailyWindowMs?: number
  readonly weeklyWindowMs?: number
  readonly preUpgradeWindowMs?: number
  /** 手动 / 自动桶保留份数，缺省 3。 */
  readonly keepRecent?: number
}): ScheduledRetentionPlan => {
  const now = isUsableTime(input?.now) ? input.now : 0
  const dailyWindow = isNonNegInt(input?.dailyWindowMs) ? input.dailyWindowMs : DAILY_RETENTION_MS
  const weeklyWindow = isNonNegInt(input?.weeklyWindowMs) ? input.weeklyWindowMs : WEEKLY_RETENTION_MS
  const preUpgradeWindow = isNonNegInt(input?.preUpgradeWindowMs) ? input.preUpgradeWindowMs : PRE_UPGRADE_RETENTION_MS
  const keepRecent = isNonNegInt(input?.keepRecent) ? input.keepRecent : 3

  const seen = new Set<string>()
  const points: ScheduledBackupPoint[] = []
  for (const point of input?.points ?? []) {
    if (!point || typeof point.backupId !== 'string' || point.backupId.trim() === '' || seen.has(point.backupId)) {
      continue
    }
    seen.add(point.backupId)
    points.push(point)
  }
  // 新→旧；时间不可用的排最后（不占最新位，与 retention.ts 的 NaN 口径一致）。
  const ordered = [...points].sort((a, b) => {
    const aOk = isUsableTime(a.createdAt)
    const bOk = isUsableTime(b.createdAt)
    if (aOk && bOk) {
      const diff = (b.createdAt as number) - (a.createdAt as number)
      return diff !== 0 ? diff : a.backupId.localeCompare(b.backupId)
    }
    if (aOk !== bOk) {
      return aOk ? -1 : 1
    }
    return a.backupId.localeCompare(b.backupId)
  })

  const keep = new Set<string>()
  const reasons: Record<string, string[]> = {}
  const mark = (id: string, code: string): void => {
    keep.add(id)
    const list = reasons[id] ?? (reasons[id] = [])
    if (!list.includes(code)) {
      list.push(code)
    }
  }
  const note = (id: string, code: string): void => {
    const list = reasons[id] ?? (reasons[id] = [])
    if (!list.includes(code)) {
      list.push(code)
    }
  }

  /**
   * 淘汰理由只记在**真会淘汰**的点上：被「最后有效点 / 受保护」这类更强规则留住的点，
   * 不该同时挂着「窗口过期」——那会让状态页把「因为它是唯一可用的所以留下」读成「过期但还没删」。
   */
  const dropNote = (id: string, code: string): void => {
    if (!keep.has(id)) {
      note(id, code)
    }
  }

  for (const point of ordered) {
    if (point.protected === true) {
      mark(point.backupId, 'protected')
    }
  }
  const lastValid = ordered.find((point) => point.verified && point.nonEmpty !== false && isUsableTime(point.createdAt))
  if (lastValid !== undefined) {
    mark(lastValid.backupId, 'last-valid-point')
  }

  const buckets = { day: new Set<number>(), week: new Set<number>() }
  let manualKept = 0
  for (const point of ordered) {
    if (!isUsableTime(point.createdAt)) {
      note(point.backupId, 'timestamp-unusable')
      continue
    }
    if (!point.verified) {
      // 未验证的点不占保护名额，也不给新名额：它读不回来，留住它只是占空间。
      note(point.backupId, 'unverified')
      continue
    }
    const age = now - point.createdAt
    switch (point.tier) {
      case 'pre-upgrade': {
        if (age <= preUpgradeWindow) {
          mark(point.backupId, 'pre-upgrade-protected')
        } else {
          dropNote(point.backupId, 'pre-upgrade-window-expired')
        }
        break
      }
      case 'daily': {
        if (age > dailyWindow) {
          dropNote(point.backupId, 'daily-window-expired')
          break
        }
        const bucket = Math.floor(point.createdAt / DAY_MS)
        if (buckets.day.has(bucket)) {
          dropNote(point.backupId, 'same-day')
        } else {
          buckets.day.add(bucket)
          mark(point.backupId, 'daily-newest-of-day')
        }
        break
      }
      case 'weekly': {
        if (age > weeklyWindow) {
          dropNote(point.backupId, 'weekly-window-expired')
          break
        }
        const bucket = Math.floor(point.createdAt / WEEK_MS)
        if (buckets.week.has(bucket)) {
          dropNote(point.backupId, 'same-week')
        } else {
          buckets.week.add(bucket)
          mark(point.backupId, 'weekly-newest-of-week')
        }
        break
      }
      default: {
        // 手动 / 自动（间隔触发）桶：只留最近 keepRecent 份有效点。
        if (manualKept < keepRecent) {
          manualKept += 1
          mark(point.backupId, 'recent-manual')
        } else {
          dropNote(point.backupId, 'over-recent-quota')
        }
        break
      }
    }
  }

  const kept = ordered.filter((point) => keep.has(point.backupId))
  const dropped = ordered.filter((point) => !keep.has(point.backupId))
  const dropReasons: Record<string, string[]> = {}
  for (const point of kept) {
    dropReasons[point.backupId] = reasons[point.backupId] ?? []
  }
  return {
    keep: kept.map((point) => point.backupId),
    drop: dropped.map((point) => point.backupId).reverse(),
    reasons: dropReasons,
    lastValidPointId: lastValid?.backupId ?? null,
  }
}

// ───────────────────────────────────────── 状态汇报

export type BackupFailureRecord = {
  readonly at: number
  readonly reason: string
  readonly detail: string
}

/** 需要跨进程保留的调度状态（由装配层落到私有目录；本模块只定义形状）。 */
export type PersistedSchedulerState = {
  readonly lastSuccessAt: number | null
  readonly coveredWriteSeq: number | null
  readonly lastAttemptAt: number | null
  readonly lastFailure: BackupFailureRecord | null
}

export const emptySchedulerState = (): PersistedSchedulerState => ({
  lastSuccessAt: null,
  coveredWriteSeq: null,
  lastAttemptAt: null,
  lastFailure: null,
})

export type BackupPointExpiry = {
  /** 最早会过期的点（时间窗口到了、又没被豁免保护）。没有 = null。 */
  readonly nextExpiryAt: number | null
  readonly expiringPointIds: readonly string[]
}

export type SchedulerStatusSnapshot = PersistedSchedulerState & {
  readonly now: number
  readonly nextDueAt: number | null
  readonly missed: MissedWindowReport
  readonly expiry: BackupPointExpiry
  /** **固定** `not-evidence`：调度间隔不是 RPO 达标证据（模块头 (A) 的机械提醒）。 */
  readonly rpoEvidence: 'not-evidence'
  readonly detail: string
}

/**
 * 状态快照：**只复述事实**。
 * 没有成功备份过 → `lastSuccessAt: null`（不是「刚刚」，也不是「未知所以不显示」）；
 * 失败过 → 留 `lastFailure`（时间 + 原因码），不因为后来成功过一次就把失败抹掉；
 * 过期与错过窗口分开报：一个是「现有备份点什么时候会被清理」，一个是「该做的备份没做成」。
 */
export const backupSchedulerStatus = (input: {
  readonly state: PersistedSchedulerState
  readonly now: number
  readonly intervalMs?: number
  readonly points?: readonly ScheduledBackupPoint[]
}): SchedulerStatusSnapshot => {
  const state = input?.state ?? emptySchedulerState()
  const now = isUsableTime(input?.now) ? input.now : 0
  const interval = isNonNegInt(input?.intervalMs) && input.intervalMs > 0 ? input.intervalMs : BACKUP_INTERVAL_MS
  const missed = detectMissedWindows({ now, lastSuccessAt: state.lastSuccessAt, intervalMs: interval })
  const nextDueAt = isUsableTime(state.lastSuccessAt) ? state.lastSuccessAt + interval : now
  const plan = planScheduledRetention({ points: input?.points ?? [], now })
  const dropSet = new Set(plan.drop)
  const expiring = (input?.points ?? [])
    .filter((point) => dropSet.has(point.backupId) && isUsableTime(point.createdAt))
    .map((point) => ({ id: point.backupId, at: point.createdAt as number }))
    .sort((a, b) => a.at - b.at)
  const expiry: BackupPointExpiry = {
    nextExpiryAt: expiring.length === 0 ? null : (expiring[0] as { at: number }).at,
    expiringPointIds: expiring.map((item) => item.id),
  }
  const parts = [
    state.lastSuccessAt === null ? '从未成功备份过' : `上次成功备份 ${new Date(state.lastSuccessAt).toISOString()}`,
    state.coveredWriteSeq === null ? '未覆盖任何写入序号' : `覆盖到写入序号 ${state.coveredWriteSeq}`,
    missed.missed ? missed.detail : '未见错过窗口',
    state.lastFailure === null ? '没有失败记录' : `最近一次失败：${state.lastFailure.reason}`,
  ]
  return {
    ...state,
    now,
    nextDueAt,
    missed,
    expiry,
    rpoEvidence: 'not-evidence',
    detail: `${parts.join('；')}（调度间隔 ${Math.round(interval / 60000)} 分钟不是 RPO 证据）`,
  }
}

// ───────────────────────────────────────── 端口与生产状态机

export type BackupRunOutcome =
  | {
      readonly ok: true
      readonly backupId: string
      readonly verifiedObjects: number
      readonly declaredObjects: number
      readonly detail: string
    }
  | {
      readonly ok: false
      readonly reason: string
      readonly detail: string
      readonly failures?: readonly string[]
    }

export type BackupRunRequest = {
  readonly reason: TriggerReason
  readonly at: number
  readonly coveredWriteSeq: number
}

/**
 * 真正执行一次备份的端口（生产 = `@jingluo/infrastructure/storage/outbox` 的调度执行器）。
 * 合同：**只有逐对象读回核验 + 认证都过了才允许 `ok: true`**；「归档写下去了」不够。
 */
export type BackupRunnerPort = {
  runBackup(request: BackupRunRequest): Promise<BackupRunOutcome>
}

/** 应用生命周期端口（前台 / 后台）。由装配层接真实平台事件；用例注入假事件源。 */
export type SchedulerLifecyclePort = {
  onActive(run: () => void): () => void
  onInactive(run: () => void): () => void
}

/**
 * 定时器端口。**注入而不是 `setInterval`**：一是本层要保持可测，二是「进程被杀后不补跑」
 * 这件事必须在类型上就成立 —— 定时器只提供「下一个 tick」，从不承诺「一定发生」。
 */
export type SchedulerTimerPort = {
  every(ms: number, run: () => void): () => void
}

export type BackupSchedulerDeps = {
  readonly now: () => number
  /** 已确认落盘的最后写入序号（L2 操作日志）。读不出来就抛：调度器据此停止触发，不猜。 */
  readonly readDurableWriteSeq: () => Promise<number>
  readonly readState: () => Promise<PersistedSchedulerState | null>
  readonly writeState: (state: PersistedSchedulerState) => Promise<void>
  readonly runner: BackupRunnerPort
  readonly lifecycle: SchedulerLifecyclePort
  readonly timer: SchedulerTimerPort
  /** 现有备份点（用于报告过期，不影响触发）。 */
  readonly readPoints?: () => Promise<readonly ScheduledBackupPoint[]>
  readonly intervalMs?: number
  /** 诊断出口（可选）：错过窗口、备份失败都从这里留痕。 */
  readonly recordEvent?: (event: string, fields: Record<string, unknown>) => void
}

export type SchedulerTickResult = {
  readonly decision: TriggerDecision
  readonly ran: boolean
  readonly run: BackupRunOutcome | null
  readonly status: SchedulerStatusSnapshot
}

/**
 * `BackupSchedulerPort` 的 core 侧生产实现：一个真状态机，端口全注入。
 *
 * 与「纯函数判定」的区别只在这几件实事上：
 *   · `start()` 注册生命周期与定时器，并立刻 tick 一次 —— 为了在下次启动时**先报出错过窗口**；
 *   · 一次只跑一个备份（`already-running`），避免前后台切换把两代同时写出来；
 *   · 成功才写 `lastSuccessAt` / `coveredWriteSeq`，失败只写 `lastFailure` 与 `lastAttemptAt`
 *     —— 失败不许推进「覆盖到哪」这个指针，否则下一次会因为「没有新写入」而永远不再补备份。
 */
export type BackupSchedulerPort = {
  start(): Promise<void>
  stop(): void
  tick(): Promise<SchedulerTickResult>
  status(): Promise<SchedulerStatusSnapshot>
}

export const createBackupScheduler = (deps: BackupSchedulerDeps): BackupSchedulerPort => {
  const interval = isNonNegInt(deps.intervalMs) && deps.intervalMs > 0 ? deps.intervalMs : BACKUP_INTERVAL_MS
  let active = false
  let running = false
  let started = false
  let unsubscribers: Array<() => void> = []
  let cached: PersistedSchedulerState = emptySchedulerState()
  const record = (event: string, fields: Record<string, unknown>): void => {
    try {
      deps.recordEvent?.(event, fields)
    } catch {
      // 诊断出口坏掉不许影响调度结论。
    }
  }

  const readState = async (): Promise<PersistedSchedulerState> => {
    try {
      const stored = await deps.readState()
      cached = stored === null ? emptySchedulerState() : stored
    } catch {
      // 读不出状态：保留内存里的那份，并留痕 —— 不静默当成「什么都没有」。
      record('backup-scheduler-state-unreadable', { flow: 'backup' })
    }
    return cached
  }

  const persist = async (next: PersistedSchedulerState): Promise<void> => {
    cached = next
    try {
      await deps.writeState(next)
    } catch {
      record('backup-scheduler-state-write-failed', { flow: 'backup' })
    }
  }

  const snapshot = async (now: number, state: PersistedSchedulerState): Promise<SchedulerStatusSnapshot> => {
    let points: readonly ScheduledBackupPoint[] = []
    if (deps.readPoints !== undefined) {
      try {
        points = await deps.readPoints()
      } catch {
        record('backup-scheduler-points-unreadable', { flow: 'backup' })
      }
    }
    return backupSchedulerStatus({ state, now, intervalMs: interval, points })
  }

  const off = (reason: TriggerReason, detail: string, now: number, state: PersistedSchedulerState): Promise<SchedulerTickResult> =>
    snapshot(now, state).then((status) => ({
      decision: { trigger: false, reason, detail, at: null, coveredWriteSeq: null },
      ran: false,
      run: null,
      status,
    }))

  const tick = async (): Promise<SchedulerTickResult> => {
    const now = deps.now()
    const state = await readState()
    if (running) {
      return off('already-running', '上一次备份还没结束：本次不叠加', now, state)
    }
    let durableWriteSeq: number
    try {
      durableWriteSeq = await deps.readDurableWriteSeq()
    } catch (err) {
      return off('state-unreadable', `读不到已确认落盘的写入序号：${String(err).slice(0, 120)}`, now, state)
    }
    const decision = decideBackupTrigger({
      now,
      appActive: active,
      durableWriteSeq,
      lastSuccessAt: state.lastSuccessAt,
      lastSuccessWriteSeq: state.coveredWriteSeq,
      lastAttemptAt: state.lastAttemptAt,
      intervalMs: interval,
    })
    if (!decision.trigger) {
      return { decision, ran: false, run: null, status: await snapshot(now, state) }
    }
    running = true
    let run: BackupRunOutcome
    try {
      run = await deps.runner.runBackup({
        reason: decision.reason,
        at: now,
        coveredWriteSeq: decision.coveredWriteSeq ?? durableWriteSeq,
      })
    } catch (err) {
      run = { ok: false, reason: 'runner-threw', detail: String(err).slice(0, 200) }
    } finally {
      running = false
    }
    const next: PersistedSchedulerState = run.ok
      ? {
          lastSuccessAt: now,
          coveredWriteSeq: decision.coveredWriteSeq ?? durableWriteSeq,
          lastAttemptAt: now,
          lastFailure: state.lastFailure,
        }
      : {
          ...state,
          lastAttemptAt: now,
          lastFailure: { at: now, reason: run.reason, detail: run.detail },
        }
    await persist(next)
    if (!run.ok) {
      record('backup-scheduler-run-failed', {
        flow: 'backup',
        reason: run.reason,
        detail: run.detail,
        status: 'failed',
      })
    }
    return { decision, ran: true, run, status: await snapshot(now, next) }
  }

  const status = async (): Promise<SchedulerStatusSnapshot> => {
    const now = deps.now()
    return snapshot(now, await readState())
  }

  const start = async (): Promise<void> => {
    if (started) {
      return
    }
    started = true
    unsubscribers = [
      deps.lifecycle.onActive(() => {
        active = true
        void tick().catch(() => undefined)
      }),
      deps.lifecycle.onInactive(() => {
        active = false
      }),
      deps.timer.every(interval, () => {
        void tick().catch(() => undefined)
      }),
    ]
    // 启动即 tick 一次：进程被杀之后定时器不会补跑，所以「错过窗口」只能在这里被测出来并上报。
    await tick()
    const reported = await status()
    if (reported.missed.missed) {
      record('backup-scheduler-missed-window', {
        flow: 'backup',
        status: 'missed',
        windows: reported.missed.windows,
        overdueMs: reported.missed.overdueMs,
      })
    }
  }

  const stop = (): void => {
    for (const unsubscribe of unsubscribers) {
      try {
        unsubscribe()
      } catch {
        // 退订失败不影响已停这个结论。
      }
    }
    unsubscribers = []
    started = false
    active = false
  }

  return { start, stop, tick, status }
}
