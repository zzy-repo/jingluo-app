/**
 * P3-f：恢复安全模式检测（纯函数；读取端口全部注入；本批不接线启动流程）。
 *
 * reason 名与产品迁移状态机 `reconcileWitnesses`（src/services/storage/migration/state.ts，feat/910 系，
 * 提交 94eb7980；本重构分支不含该文件）的 `blocked.detail` 逐字一致，如 'state-file-corrupt-and-sqlite-meta-committed'。
 * 本函数只复述同一判定口径，不替代产品逻辑：任何读取端口抛错都按「无法确认」失败关闭，进入安全模式。
 */
import type { SnapshotInfo } from './types.js'

export const SAFE_MODE_REASONS = {
  stateCorruptMetaCommitted: 'state-file-corrupt-and-sqlite-meta-committed',
  stateCorruptSqliteUnreadable: 'state-file-corrupt-and-sqlite-unreadable',
  stateMissingSqliteUnreadable: 'state-file-missing-and-sqlite-unreadable',
  committedMetaMissing: 'state-file-committed-but-sqlite-meta-missing',
  sqliteUnavailableAfterCommit: 'sqlite-unavailable-after-commit',
  summaryWithoutSession: 'summary-without-session',
} as const

export type StateFileRead =
  | { kind: 'absent' }
  | { kind: 'corrupt' }
  | { kind: 'ok'; phase: string; sourceFingerprint?: string }

export type SqliteWitness = {
  committedAt?: string
  migratedFrom?: string
  hasData?: boolean
  absent?: boolean
  unavailable?: boolean
}

export type IdbConsistencyRead = { sessionIds: readonly string[]; summaryIds: readonly string[]; missingFileRefs: number }

export type SafeModeDeps = {
  readStateFile?: () => Promise<StateFileRead>
  readSqliteWitness?: () => Promise<SqliteWitness>
  readIdbConsistency?: () => Promise<IdbConsistencyRead>
  listSnapshots?: () => Promise<readonly SnapshotInfo[]>
}

export type SafeModeResult = {
  safeMode: boolean
  reasons: string[]
  warnings: string[]
  /** 已提交、校验有效、非空的快照 id，新→旧。 */
  restorable: string[]
}

const stateReasons = (file: StateFileRead, w: SqliteWitness): string[] => {
  const committed = typeof w.committedAt === 'string' && w.committedAt.length > 0
  if (file.kind === 'absent') {
    return !committed && w.unavailable === true ? [SAFE_MODE_REASONS.stateMissingSqliteUnreadable] : []
  }
  if (file.kind === 'corrupt') {
    if (committed) {return [SAFE_MODE_REASONS.stateCorruptMetaCommitted]}
    return w.unavailable === true ? [SAFE_MODE_REASONS.stateCorruptSqliteUnreadable] : []
  }
  if (file.phase === 'committed') {
    if (w.unavailable === true || w.absent === true) {return [SAFE_MODE_REASONS.sqliteUnavailableAfterCommit]}
    if (committed || w.hasData === true) {return []}
    return [SAFE_MODE_REASONS.committedMetaMissing]
  }
  if (!committed) {return []}
  const fp = file.sourceFingerprint
  return file.phase === 'verified' && fp !== undefined && w.migratedFrom === fp
    ? []
    : [`state-file-${file.phase}-but-sqlite-meta-committed`]
}

const attempt = async <T>(label: string, reasons: string[], read: (() => Promise<T>) | undefined): Promise<T | undefined> => {
  if (!read) {return undefined}
  try {
    return await read()
  } catch {
    reasons.push(`witness-read-failed:${label}`)
    return undefined
  }
}

export const detectInconsistentState = async (deps: SafeModeDeps): Promise<SafeModeResult> => {
  const reasons: string[] = []
  const warnings: string[] = []
  const file = await attempt('state-file', reasons, deps.readStateFile)
  const sqlite = await attempt('sqlite', reasons, deps.readSqliteWitness)
  if (file) {reasons.push(...stateReasons(file, sqlite ?? {}))}
  const idb = await attempt('idb', reasons, deps.readIdbConsistency)
  if (idb) {
    const sessions = new Set(idb.sessionIds)
    const summaries = new Set(idb.summaryIds)
    if ([...summaries].some((id) => !sessions.has(id))) {reasons.push(SAFE_MODE_REASONS.summaryWithoutSession)}
    // 摘要可由会话重建，只告警；缺图引用是合法状态（D6），不算不一致。
    if ([...sessions].some((id) => !summaries.has(id))) {warnings.push('session-without-summary')}
  }
  let restorable: string[] = []
  if (deps.listSnapshots) {
    try {
      restorable = [...(await deps.listSnapshots())]
        .filter((s) => s.state === 'committed' && s.valid && s.objects > 0)
        .sort((a, b) => b.generation - a.generation)
        .map((s) => s.snapshotId)
    } catch {
      warnings.push('snapshot-list-failed')
    }
  }
  return { safeMode: reasons.length > 0, reasons, warnings, restorable }
}
