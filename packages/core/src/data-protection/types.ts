/**
 * F15 数据保护：backupNow / listRecoveryPoints / inspect / restore / getProtectionStatus —— 类型与端口。
 *
 * 这一层包住**已有的** `services/chat/protection/**` 与 `services/chat/backup.ts`，
 * 不重写快照/恢复逻辑（那些已经过 DP-1/DP-2/P3-f/P3-i 的验收）。
 *
 * 三条不可退让的约束（DS09 / B24）：
 * 1. **不拥有第二份可编辑主库**：本层的端口里**没有任何写入现场数据的方法** ——
 *    目录端口只有 `list` / `preview`，恢复只能经 `restore` 一个原子入口（它内部是
 *    staging → 校验 → 单事务提交）。本层不做「顺手改一条会话」这种事，也 import 不到 db.ts。
 * 2. **状态必须如实**：「已保存」「已备份」「用户已存外部副本」是三件不同的事，
 *    各自由**独立的证据端口**给出，互不顶替；拿不到证据就是 `unknown`，不是 `yes` 也不是 `no`。
 * 3. **伪造成功必须被拒**：`backupNow` 只有在**回读到**「新增了一代、且它是 committed 且
 *    逐对象校验通过」时才返回成功；恢复同理，端口返回 `ok:true` 却缺计数一律判失败。
 */

/** 三态真值：`unknown` 是正确答案的一半，不要用 `no` 代替它。 */
export type TruthState = 'yes' | 'no' | 'unknown'

/** 恢复点行（与 `protection/restoreList.ts` 的 SnapshotInfo 同口径的展示视图）。 */
export type RecoveryPointRow = {
  id: string
  generation: number
  createdAt: number
  operation: string
  state: 'staging' | 'committed'
  /** 逐对象 sha256 全部对账通过的代才是 true。 */
  valid: boolean
  invalidReasons: readonly string[]
  sessions: number
  files: number
  missing: number
  bytes: number
}

export type DiffCount = { added: number; removed: number; changed: number; same: number }

export type RecoveryPointCounts = { sessions: number; files: number; missing: number; messages: number }

export type RecoveryPointPreview = {
  id: string
  counts: RecoveryPointCounts
  /** 没提供现场只读视图时为 null（不猜「差异为 0」）。 */
  diff: { sessions: DiffCount; files: DiffCount } | null
}

/**
 * 只读恢复点目录端口。
 * 生产装配 = `backup.openRestoreRuntime()` 的 `list` / `preview`（内部接 `listSnapshots` /
 * `previewRestore`）。**故意没有 setProtected / 任何写方法**：本层不该拥有改快照库的能力。
 */
export interface RecoveryPointCatalog {
  /** 枚举 + 逐对象校验。读失败必须抛错（本层据此返回 unreadable，不返回空列表）。 */
  list(): Promise<readonly RecoveryPointRow[]>
  preview(id: string): Promise<RecoveryPointPreview>
}

/** 快照守卫（生产 = `backup.createPreRestoreSnapshotGuard()`）：内部 capture → 对账 → commit。 */
export type SnapshotGuardFn = <T>(run: () => Promise<T>) => Promise<T>

/** 恢复端口的结果形状（生产 = `backup.openRestoreRuntime()` 的 `restore`）。 */
export type RestorePortResult =
  | {
      ok: true
      rollbackPointIds: readonly string[]
      restored: { sessions: number; files: number; missingFiles: number }
    }
  | { ok: false; phase: string; code: string; detail: string; rollbackPointIds: readonly string[] }

export interface RestorePort {
  restore(id: string): Promise<RestorePortResult>
}

/** 「已保存」证据：由存储写入方给出最后一次**确认落盘**的时间。拿不到就是 null。 */
export interface SavedEvidencePort {
  lastAcknowledgedWrite(): Promise<{ at: number } | null>
}

/** 「用户已存外部副本」证据：只能由用户确认或导出落地的事实给出，本层不推断。 */
export interface ExternalCopyPort {
  state(): Promise<{ state: TruthState; at?: number | null; note?: string }>
}

export type BackupOutcome =
  | {
      ok: true
      recoveryPointId: string
      generation: number
      createdAt: number
      sessions: number
      files: number
    }
  | {
      ok: false
      reason: 'catalog-unreadable' | 'guard-failed' | 'no-recovery-point' | 'unverified-recovery-point'
      detail: string
    }

export type RecoveryPointListResult =
  | { ok: true; points: readonly RecoveryPointRow[]; verified: number }
  | { ok: false; reason: 'unreadable'; detail: string }

export type RecoveryPointInspectResult =
  | { ok: true; point: RecoveryPointRow; preview: RecoveryPointPreview }
  | {
      ok: false
      reason: 'not-found' | 'not-committed' | 'invalid' | 'unreadable'
      detail: string
      invalidReasons?: readonly string[]
    }

export type RestoreOutcome =
  | {
      ok: true
      recoveryPointId: string
      rollbackPointIds: readonly string[]
      restored: { sessions: number; files: number; missingFiles: number }
    }
  | {
      ok: false
      reason: 'not-found' | 'port-failed' | 'inconsistent-result' | 'catalog-unreadable'
      phase: string
      code: string
      detail: string
      rollbackPointIds: readonly string[]
    }

/** 一条状态维度：`at` 是证据时间（没有证据就是 null），`note` 是给用户看的一句话来源。 */
export type StatusDimension = {
  state: TruthState
  at: number | null
  note: string
}

export type ProtectionStatus = {
  /** 本机数据是否确认写进了存储（不是「有没有恢复点」）。 */
  saved: StatusDimension
  /** 是否存在**校验通过**的本机恢复点。 */
  backedUp: StatusDimension & {
    recoveryPointId: string | null
    points: number
    verifiedPoints: number
  }
  /** 用户是否已在本机之外留有副本（导出到别处 / 云盘 / 电脑）。 */
  externalCopy: StatusDimension
  /** 本次结论的生成时刻（注入的 clock）。 */
  asOf: number
}
