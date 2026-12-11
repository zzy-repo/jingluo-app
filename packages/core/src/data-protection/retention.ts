/**
 * W13-07 / 子项 A：备份保留策略（纯函数：无 IO、无时钟、无随机，只做排序与配额）。
 *
 * 上游 2.0.2 的产品口径（#993 / #1005 / #1006）：
 *   · 手动 / 自动备份保留**最新 3 份**；
 *   · 恢复前安全备份另外保留 **K = 2** 份 —— 总上限 3 + 2 = 5；
 *   · 恢复后清理必须**豁免本次选中的那个备份**，否则用户从 A 恢复完，清理把 A 删掉，
 *     下一次恢复就没有 A 了（#1005 / #1006 报的就是这个）；
 *   · 时间戳损坏（NaN / 非数字）的备份**不得占据最新保护位**：`sort` 里 NaN 的比较恒为 false，
 *     直接排序会让它乱序落进「最新 3 份」里，把一份真的最新备份挤出去删掉。所以时间不可用的
 *     条目一律排在同桶所有可用条目之后，**不分配名额**（只有被 `protectIds` 命中才留）；
 *   · 空库 / 丢库时安全备份**不挡死恢复**（#993）：没有数据可备份就不该逼用户先备份 ——
 *     见 {@link requiresSafetyBackupBeforeRestore}。
 *
 * 为什么放在 features 层而不是 `services/chat/protection/restoreRetention.ts`：
 * 那一份管的是**快照代**（generation / dependsOn / quotaBytes / 受保护点），是内核里的
 * 存储配额算法；这里管的是**用户看得见的备份文件**（b-<ts>.zip 那一套）的「留几份」产品规则。
 * 两套输入形状完全不同，混在一起会让任何一边改口径都动到另一边的断言。本文件不 import 内核，
 * 内核也不认识这里 —— 边界见 `src/features/data-protection/README.md`。
 */

/** 手动 / 自动备份保留份数（上游 #993：最新 3 份）。 */
export const KEEP_MANUAL_DEFAULT = 3
/** 恢复前安全备份保留份数（上游 #993：K = 2）。 */
export const KEEP_SAFETY_DEFAULT = 2
/** 总上限：3 + 2 = 5。注意受保护项（恢复目标）不受这个数字约束，见下。 */
export const MAX_TOTAL_BACKUPS = KEEP_MANUAL_DEFAULT + KEEP_SAFETY_DEFAULT

/** 备份种类：`manual` = 手动 / 自动备份；`safety` = 恢复前安全备份。 */
export type BackupSetKind = 'manual' | 'safety'

export type RetentionEntry = {
  readonly id: string
  /** 缺省 / 非法值按 `manual` 处理：宁可早点淘汰，也不让一条脏 kind 撑出无限保留。 */
  readonly kind?: BackupSetKind | string | null
  /** 毫秒时间戳。**容许 NaN / null / undefined**（真实世界里确实会出现解析失败的备份名）。 */
  readonly createdAt?: number | null
  /** 只用于展示，本策略不按体积淘汰（体积归内核的 quotaBytes）。 */
  readonly bytes?: number
}

export type RetentionInput = {
  readonly entries: readonly RetentionEntry[]
  /** 手动 / 自动备份保留份数，缺省 3。 */
  readonly keepManual?: number
  /** 安全备份保留份数，缺省 2。 */
  readonly keepSafety?: number
  /** 必须保留的 id（本次恢复选中的那个备份）。命中即永不删除，且**不占用**上面两个名额。 */
  readonly protectIds?: readonly string[] | null
}

export type RetentionPlan = {
  /** 保留的 id：新→旧（时间不可用的排最后，按 id 升序）。 */
  keep: string[]
  /** 删除的 id：旧→新（时间不可用的排最前，它们优先被淘汰）。 */
  remove: string[]
  /** 每个出现过的 id 的判定依据（机器可读代码，见文件头的代码表）。 */
  reasons: Record<string, string[]>
}

/**
 * reasons 里会出现的代码：
 *
 * | 代码 | 含义 |
 * |---|---|
 * | `newest-manual` | 落在「最新 3 份手动 / 自动备份」名额里 |
 * | `newest-safety` | 落在「最新 2 份恢复前安全备份」名额里 |
 * | `protected` | `protectIds` 命中：本次恢复目标，清理不得删除（不占名额） |
 * | `over-manual-quota` | 手动桶名额已满，且不在保护集里 → 删 |
 * | `over-safety-quota` | 安全桶名额已满，且不在保护集里 → 删 |
 * | `timestamp-unusable` | 时间戳损坏（NaN / 缺失 / 非数字）：不占最新保护位，且不在保护集里 → 删 |
 */

/** 时间戳可用 = 有限数字（NaN / Infinity / 非数字一律不可用）。 */
export const isUsableTimestamp = (value: unknown): value is number =>
  typeof value === 'number' && Number.isFinite(value)

const kindOf = (entry: RetentionEntry): BackupSetKind => (entry.kind === 'safety' ? 'safety' : 'manual')

const clampKeep = (value: unknown, fallback: number): number => {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    return fallback
  }
  const floor = Math.floor(value)
  return floor > 0 ? floor : 0
}

/** 时间可用的条目按 createdAt 降序 + id 升序（稳定）；不可用的整段排在后面。 */
const compareKeepOrder = (a: RetentionEntry, b: RetentionEntry): number => {
  const aOk = isUsableTimestamp(a.createdAt)
  const bOk = isUsableTimestamp(b.createdAt)
  if (aOk && bOk) {
    const diff = (b.createdAt as number) - (a.createdAt as number)
    return diff !== 0 ? diff : a.id.localeCompare(b.id)
  }
  // 可用的永远排在不可用的前面：这就是「NaN 不占最新位」的机械实现。
  if (aOk !== bOk) {
    return aOk ? -1 : 1
  }
  return a.id.localeCompare(b.id)
}

/** 淘汰顺序 = keep 顺序的反面：时间不可用的先删，然后最旧的先删。 */
const compareRemoveOrder = (a: RetentionEntry, b: RetentionEntry): number => -compareKeepOrder(a, b)

/** 同 id 重复出现只认第一条（避免调用方拼错列表时把一份备份算两次）。 */
const dedupeById = (entries: readonly RetentionEntry[]): RetentionEntry[] => {
  const seen = new Set<string>()
  const out: RetentionEntry[] = []
  for (const entry of entries ?? []) {
    if (!entry || typeof entry.id !== 'string' || entry.id === '' || seen.has(entry.id)) {
      continue
    }
    seen.add(entry.id)
    out.push(entry)
  }
  return out
}

/**
 * 保留策略：给定备份清单，算出「留哪些 / 删哪些 / 为什么」。
 *
 * 三条不可退让的性质（用例逐条钉住）：
 * 1. **受保护项永不被删**，即使它比所有名额都旧、即使时间戳是 NaN；
 * 2. **NaN 时间戳不占最新位**：3 份正常 + 1 份 NaN、名额 3 → 删的是那份 NaN；
 * 3. **纯函数**：同一输入必得同一输出（排序是全序，不依赖 `Array#sort` 的稳定性）。
 */
export const planRetention = (input: RetentionInput): RetentionPlan => {
  const keepManual = clampKeep(input?.keepManual, KEEP_MANUAL_DEFAULT)
  const keepSafety = clampKeep(input?.keepSafety, KEEP_SAFETY_DEFAULT)
  const protectedIds = new Set<string>(
    (input?.protectIds ?? []).filter((id): id is string => typeof id === 'string' && id !== '')
  )
  const entries = dedupeById(input?.entries ?? [])

  const reasons: Record<string, string[]> = {}
  const mark = (id: string, code: string): void => {
    const list = reasons[id]
    if (list) {
      if (!list.includes(code)) {
        list.push(code)
      }
      return
    }
    reasons[id] = [code]
  }

  const buckets: Record<BackupSetKind, { dated: RetentionEntry[]; undated: RetentionEntry[] }> = {
    manual: { dated: [], undated: [] },
    safety: { dated: [], undated: [] },
  }
  for (const entry of entries) {
    const bucket = buckets[kindOf(entry)]
    if (isUsableTimestamp(entry.createdAt)) {
      bucket.dated.push(entry)
    } else {
      bucket.undated.push(entry)
    }
  }

  const keepSet = new Set<string>()
  for (const kind of ['manual', 'safety'] as const) {
    const quota = kind === 'manual' ? keepManual : keepSafety
    const bucket = buckets[kind]
    bucket.dated.sort((a, b) => (b.createdAt as number) - (a.createdAt as number) || a.id.localeCompare(b.id))
    bucket.undated.sort((a, b) => a.id.localeCompare(b.id))
    // 只从「时间可用」的条目里分配名额；undated 一个名额都不给（NaN 不占最新位）。
    for (const entry of bucket.dated.slice(0, quota)) {
      keepSet.add(entry.id)
      mark(entry.id, kind === 'manual' ? 'newest-manual' : 'newest-safety')
    }
  }

  // 豁免在名额分配之后叠加：它既不被删，也不把别的正常备份挤出去。
  for (const entry of entries) {
    if (protectedIds.has(entry.id)) {
      keepSet.add(entry.id)
      mark(entry.id, 'protected')
    }
  }

  for (const entry of entries) {
    if (keepSet.has(entry.id)) {
      continue
    }
    if (!isUsableTimestamp(entry.createdAt)) {
      mark(entry.id, 'timestamp-unusable')
    } else {
      mark(entry.id, kindOf(entry) === 'manual' ? 'over-manual-quota' : 'over-safety-quota')
    }
  }

  return {
    keep: entries.filter((entry) => keepSet.has(entry.id)).sort(compareKeepOrder).map((entry) => entry.id),
    remove: entries.filter((entry) => !keepSet.has(entry.id)).sort(compareRemoveOrder).map((entry) => entry.id),
    reasons,
  }
}

// ───────────────────────────────────── 空库 / 丢库：安全备份不挡死恢复（#993）

export type SafetyBackupGateInput = {
  /** 现场可被快照的对象数（会话 + 消息 + 原件）。0 = 空库。 */
  readonly capturableObjects: number
  /** 库是否读得出来；`false` = 丢库 / 未初始化 / 打不开。 */
  readonly datastoreReadable: boolean
}

export type SafetyBackupGate = {
  readonly required: boolean
  readonly reason: 'capture-needed' | 'datastore-empty' | 'datastore-unreadable'
  /** 给用户 / 日志看的一句话。 */
  readonly detail: string
}

/**
 * 「恢复前必须先做安全备份」这道闸该不该拦。
 *
 * 上游 #993：空库、丢库时安全备份**不挡死恢复** —— 一个没有任何数据的库没有东西可备份，
 * 逼用户先备份只会让他卡在「必须先备份」和「备份不出东西」之间，恢复永远做不了。
 * 所以这里只有**有东西可备份**时才 `required`；其余两种是「跳过并说明原因」，
 * 不是「失败」。跳过本身也要留证据（`reason` + `detail`），不能静默。
 */
export const requiresSafetyBackupBeforeRestore = (input: SafetyBackupGateInput): SafetyBackupGate => {
  const capturable = typeof input?.capturableObjects === 'number' ? input.capturableObjects : 0
  if (input?.datastoreReadable !== true) {
    return {
      required: false,
      reason: 'datastore-unreadable',
      detail: '本机库打不开（丢失或未初始化），没有数据可备份：直接放行恢复，不因「先备份」卡住用户',
    }
  }
  if (!(capturable > 0)) {
    return {
      required: false,
      reason: 'datastore-empty',
      detail: '本机库是空的，没有数据可备份：直接放行恢复，不因「先备份」卡住用户',
    }
  }
  return {
    required: true,
    reason: 'capture-needed',
    detail: `本机有 ${Math.floor(capturable)} 个对象可备份：恢复前先做一份安全备份（保留 ${KEEP_SAFETY_DEFAULT} 份）`,
  }
}

// ───────────────────────────────────── S08：安全回收（GC）—— 只清可重建项，绝不碰正文与在用原件

/**
 * 回收候选的**类别**。前三个是「可以清」的，后三个是「任何情况下都不许清」的 ——
 * 把「不许清」也做成一个类别而不是「调用方自觉不要传」，是为了让越界传参在用例里直接变红：
 * 传进来也只会得到 `category-protected`，不会被删。
 */
export type ReclaimCategory =
  /** 可重建缓存（缩略图、全文索引、预览、token 计数…）：重建一次就有，删了不丢信息 */
  | 'rebuildable-cache'
  /** 临时文件（`x.tmp`、导入落地的中间包）：只有在**确认没有任何依赖**时才可以清 */
  | 'temp-file'
  /** 旧备份文件：只有满足保留策略（超额）且不在保护集里才可以清 */
  | 'old-backup'
  /** 用户正文（会话 / 消息 / 草稿 / 记忆）：**永不回收** */
  | 'user-content'
  /** 附件原件 / 用户素材：**永不回收**（哪怕当前看不出引用 —— 引用计数漏一次就是永久丢件） */
  | 'original'
  /** 迁移中的源库 / journal / 暂存：**永不回收**（未完成的迁移必须能继续或安全回退） */
  | 'migration-data'

export type ReclaimRefs = {
  readonly sessions?: readonly string[] | null
  readonly branches?: readonly string[] | null
  readonly assets?: readonly string[] | null
  readonly backups?: readonly string[] | null
  readonly migrations?: readonly string[] | null
  /** 正在进行的迁移 id（与 `migrations` 等价，单独留一个字段便于装配侧表达「迁移持有」） */
  readonly activeMigration?: string | null
}

export type ReclaimCandidate = {
  readonly id: string
  /** 未知类别按「不许清」处理（`category-protected`）—— 未知不等于可重建。 */
  readonly category: ReclaimCategory | string
  readonly bytes?: number | null
  readonly refs?: ReclaimRefs | null
  /** `old-backup` 才有：手动 / 安全备份（走保留策略时分类配额）。 */
  readonly backupKind?: BackupSetKind | string | null
  /** `old-backup` 才有：毫秒时间戳，容许 NaN（保留策略里按「不占名额」处理）。 */
  readonly createdAt?: number | null
}

export type ReclaimPolicyInput = {
  /** 是否处于低空间。**false = 一次都不清**（回收不是日常维护，是应急手段）。 */
  readonly lowSpace: boolean
  readonly candidates?: readonly ReclaimCandidate[] | null
  /** 当前会话 id：它的临时文件 / 工作空间正在用。 */
  readonly currentSessionId?: string | null
  /** 仍然活着的会话 id（历史分支的祖先也算活着）。 */
  readonly liveSessionIds?: readonly string[] | null
  /** 仍然活着的分支 id。 */
  readonly liveBranchIds?: readonly string[] | null
  /** 用户素材 id（不可重建）。 */
  readonly userAssetIds?: readonly string[] | null
  /** 有效备份之间的依赖（旧点引用新点的公共对象）。 */
  readonly validBackupDeps?: readonly string[] | null
  /** 正在进行的迁移 id。 */
  readonly activeMigrationIds?: readonly string[] | null
  /** 最后一个有效恢复点：配额再紧也不许删（删了就没有可恢复的东西了）。 */
  readonly lastValidRestorePointId?: string | null
  /** 旧备份保留配额，缺省与 {@link planRetention} 同一口径（手动 3 / 安全 2）。 */
  readonly keepManual?: number
  readonly keepSafety?: number
}

/** 单个候选的结论；`action` 只有两种，没有「可能删」。 */
export type ReclaimDecision = {
  readonly id: string
  readonly category: string
  readonly bytes: number
  readonly action: 'remove' | 'keep'
  readonly reason: string
}

export type ReclaimPlan = {
  /** 是否真的执行了回收（`lowSpace === false` 时 false：什么都没清）。 */
  readonly ran: boolean
  /** 要删的 id（低→高价值顺序即候传入顺序）。 */
  readonly remove: readonly string[]
  readonly keep: readonly string[]
  readonly decisions: readonly ReclaimDecision[]
  /** 本次能收回的字节数。 */
  readonly reclaimedBytes: number
  /** 被保护而没动的字节数（让用户看到「不是没东西可清，是不能清」）。 */
  readonly keptBytes: number
  /** 每个 id 的判定代码（见下表），机器可读。 */
  readonly reasons: Record<string, string>
}

/**
 * `reasons` 里会出现的代码：
 *
 * | 代码 | 含义 |
 * |---|---|
 * | `space-ok` | 空间不紧张：一次都没清 |
 * | `category-protected` | 用户正文 / 原件素材 / 迁移数据：任何情况下都不删 |
 * | `last-valid-restore-point` | 最后一个有效恢复点：配额再紧也不删 |
 * | `current-session` | 当前会话正在用 |
 * | `live-session-ref` | 仍被活着的会话引用 |
 * | `live-branch-ref` | 仍被活着的分支引用（清一条分支不会误删别条分支的在用附件） |
 * | `user-asset-ref` | 仍被用户素材引用 |
 * | `valid-backup-dep` | 仍被有效备份依赖 |
 * | `active-migration-ref` | 正在进行的迁移需要它 |
 * | `temp-has-dependency` | 临时文件仍被引用：不是孤儿，不许清 |
 * | `backup-within-retention` | 在保留策略名额内（含受保护项） |
 * | `cache-rebuildable` | 可重建缓存：清 |
 * | `temp-orphan` | 确认无依赖的临时文件：清 |
 * | `backup-over-retention` | 超出保留策略名额且不在保护集：清 |
 */

const refsOf = (candidate: ReclaimCandidate): ReclaimRefs => candidate.refs ?? {}

const intersects = (left: readonly string[] | null | undefined, right: readonly string[] | null | undefined): boolean => {
  if (left === null || left === undefined || right === null || right === undefined) {
    return false
  }
  if (left.length === 0 || right.length === 0) {
    return false
  }
  const rightSet = new Set(right)
  return left.some((value) => rightSet.has(value))
}

const hasAnyRef = (refs: ReclaimRefs): boolean =>
  (refs.sessions?.length ?? 0) > 0 ||
  (refs.branches?.length ?? 0) > 0 ||
  (refs.assets?.length ?? 0) > 0 ||
  (refs.backups?.length ?? 0) > 0 ||
  (refs.migrations?.length ?? 0) > 0 ||
  (typeof refs.activeMigration === 'string' && refs.activeMigration !== '')

const RECLAIMABLE_CATEGORIES: ReadonlySet<string> = new Set(['rebuildable-cache', 'temp-file', 'old-backup'])

const safeBytes = (value: unknown): number =>
  typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0

/**
 * 安全回收计划（纯函数）。
 *
 * 低空间时**只**允许三类动作：清可重建缓存、清确认无依赖的临时文件、清超出保留策略的旧备份。
 * 四条硬红线（用例逐条钉住）：
 *
 * 1. **不删最后一个有效恢复点** —— 它在 `planRetention` 的 `protectIds` 里，配额再紧也留；
 * 2. **不删仍被引用的原件** —— 原件类别本身就永不回收；临时文件一旦有任何引用也不是孤儿；
 * 3. **清一条分支不误删别条分支仍在用的附件** —— 判定按「仍有活着的分支引用」而不是按「哪个分支被清」；
 * 4. **不删未完成迁移所需数据** —— 迁移类别永不回收，被进行中迁移引用的候选也不回收。
 *
 * 空间不紧张时 `ran === false`、`remove` 为空：回收是一次应急动作，不是每次启动都跑一遍的清扫。
 */
export const planSafeReclamation = (input: ReclaimPolicyInput): ReclaimPlan => {
  const candidates = (input?.candidates ?? []).filter(
    (candidate): candidate is ReclaimCandidate =>
      candidate !== null && candidate !== undefined && typeof candidate.id === 'string' && candidate.id !== ''
  )
  const decisions: ReclaimDecision[] = []
  const reasons: Record<string, string> = {}
  const remove: string[] = []
  const keep: string[] = []
  let reclaimedBytes = 0
  let keptBytes = 0

  const record = (candidate: ReclaimCandidate, action: 'remove' | 'keep', reason: string): void => {
    const bytes = safeBytes(candidate.bytes)
    decisions.push({ id: candidate.id, category: String(candidate.category), bytes, action, reason })
    reasons[candidate.id] = reason
    if (action === 'remove') {
      remove.push(candidate.id)
      reclaimedBytes += bytes
      return
    }
    keep.push(candidate.id)
    keptBytes += bytes
  }

  if (input?.lowSpace !== true) {
    for (const candidate of candidates) {
      record(candidate, 'keep', 'space-ok')
    }
    return { ran: false, remove, keep, decisions, reclaimedBytes, keptBytes, reasons }
  }

  const liveSessions = input.liveSessionIds ?? []
  const liveBranches = input.liveBranchIds ?? []
  const userAssets = input.userAssetIds ?? []
  const validBackupDeps = input.validBackupDeps ?? []
  const activeMigrations = input.activeMigrationIds ?? []
  const currentSessionId = typeof input.currentSessionId === 'string' ? input.currentSessionId : null
  const lastValidPointId =
    typeof input.lastValidRestorePointId === 'string' && input.lastValidRestorePointId !== ''
      ? input.lastValidRestorePointId
      : null

  // 旧备份先过一次保留策略（受保护项 = 最后有效点 + 有效备份依赖 + 被引用者）。
  const backupCandidates = candidates.filter((candidate) => candidate.category === 'old-backup')
  const protectedBackupIds = new Set<string>([
    ...(lastValidPointId === null ? [] : [lastValidPointId]),
    ...validBackupDeps,
    ...backupCandidates
      .filter((candidate) => intersects(refsOf(candidate).backups, backupCandidates.map((other) => other.id)))
      .map((candidate) => candidate.id),
  ])
  const retentionPlan = planRetention({
    entries: backupCandidates.map((candidate) => ({
      id: candidate.id,
      kind: candidate.backupKind === 'safety' ? 'safety' : 'manual',
      createdAt: isUsableTimestamp(candidate.createdAt) ? (candidate.createdAt as number) : null,
    })),
    keepManual: input.keepManual,
    keepSafety: input.keepSafety,
    protectIds: [...protectedBackupIds],
  })

  for (const candidate of candidates) {
    const category = String(candidate.category)
    const refs = refsOf(candidate)

    // 1) 类别红线：正文 / 原件素材 / 迁移数据 / 未知类别，一律不删。
    if (!RECLAIMABLE_CATEGORIES.has(category)) {
      record(candidate, 'keep', 'category-protected')
      continue
    }
    // 2) 最后一个有效恢复点：配额再紧也不删。
    if (lastValidPointId !== null && candidate.id === lastValidPointId) {
      record(candidate, 'keep', 'last-valid-restore-point')
      continue
    }
    // 3) 当前会话正在用。
    if (currentSessionId !== null && (candidate.id === currentSessionId || (refs.sessions ?? []).includes(currentSessionId))) {
      record(candidate, 'keep', 'current-session')
      continue
    }
    // 4) 仍被活着的会话引用。
    if (intersects(refs.sessions, liveSessions)) {
      record(candidate, 'keep', 'live-session-ref')
      continue
    }
    // 5) 仍被活着的分支引用（清一条分支不会误删别条分支仍在用的东西）。
    if (intersects(refs.branches, liveBranches)) {
      record(candidate, 'keep', 'live-branch-ref')
      continue
    }
    // 6) 仍被用户素材引用。
    if (intersects(refs.assets, userAssets)) {
      record(candidate, 'keep', 'user-asset-ref')
      continue
    }
    // 7) 仍被有效备份依赖。
    if (intersects(refs.backups, validBackupDeps)) {
      record(candidate, 'keep', 'valid-backup-dep')
      continue
    }
    // 8) 正在进行的迁移需要它。
    if (
      intersects(refs.migrations, activeMigrations) ||
      intersects(refs.backups, activeMigrations) ||
      (typeof refs.activeMigration === 'string' && activeMigrations.includes(refs.activeMigration))
    ) {
      record(candidate, 'keep', 'active-migration-ref')
      continue
    }

    if (category === 'old-backup') {
      record(
        candidate,
        retentionPlan.remove.includes(candidate.id) ? 'remove' : 'keep',
        retentionPlan.remove.includes(candidate.id) ? 'backup-over-retention' : 'backup-within-retention'
      )
      continue
    }
    if (category === 'temp-file') {
      // 临时文件只有在**确认没有任何依赖**时才是孤儿。
      record(candidate, hasAnyRef(refs) ? 'keep' : 'remove', hasAnyRef(refs) ? 'temp-has-dependency' : 'temp-orphan')
      continue
    }
    // rebuildable-cache：可重建，直接清（低空间下这就是第一优先）。
    record(candidate, 'remove', 'cache-rebuildable')
  }

  return { ran: true, remove, keep, decisions, reclaimedBytes, keptBytes, reasons }
}
