type StartupMilestone = 'checking' | 'staging' | 'sealing' | 'migrating' | 'applying' | 'readback' | 'verifying' | 'preparing'

export type StartupProgressStatus = Readonly<
  { phase: StartupMilestone; processedBytes?: number; totalBytes?: number; processedItems?: number; totalItems?: number; unit?: 'sessions' | 'originals' } |
  { phase: 'spool'; processedBytes: number; totalBytes?: number } |
  { phase: 'transfer'; processedBytes: number; totalBytes: number }
>

export type StartupProgressReporter = (status: StartupProgressStatus) => void

export type StartupProgressSnapshot = Readonly<{
  status: StartupProgressStatus | { phase: 'ready' }
  /** Visual stage position, not a percentage of total work or time. */
  position: number
  active: boolean
}>

export const initialStartupProgress: StartupProgressSnapshot = { status: { phase: 'checking' }, position: 0, active: true }

export const startupProgressRatio = (processed?: number, total?: number): number | undefined =>
  processed !== undefined && total !== undefined && Number.isSafeInteger(processed) &&
  Number.isSafeInteger(total) && processed >= 0 && total > 0 && processed <= total
    ? processed / total
    : undefined

// Fixed stage ticks. Stages that report valid byte or item counts interpolate within their dedicated span.
const MILESTONES: Record<StartupMilestone | 'spool', number> = {
  checking: 0, staging: 0.08, spool: 0.12, sealing: 0.55, migrating: 0.60,
  applying: 0.66, readback: 0.82, verifying: 0.90, preparing: 0.95,
}
const TRANSFER_START = 0.14
const STAGE_NEXT_TICKS: Record<StartupMilestone | 'spool', number> = {
  checking: MILESTONES.staging,
  staging: MILESTONES.spool,
  spool: TRANSFER_START,
  sealing: MILESTONES.migrating,
  migrating: MILESTONES.applying,
  applying: MILESTONES.readback,
  readback: MILESTONES.verifying,
  verifying: MILESTONES.preparing,
  preparing: 0.99,
}

const READBACK_ORIGINALS_START = 0.87

export const advanceStartupProgress = (
  previous: StartupProgressSnapshot,
  status: StartupProgressStatus,
): StartupProgressSnapshot => {
  if (previous.status.phase === 'ready') return previous
  if (status.phase === 'transfer') {
    const ratio = startupProgressRatio(status.processedBytes, status.totalBytes)
    return {
      status,
      position: Math.max(previous.position, TRANSFER_START + (ratio ?? 0) * (MILESTONES.sealing - TRANSFER_START)),
      active: ratio === undefined || ratio >= 1,
    }
  }
  const isReadbackOriginals = status.phase === 'readback' && 'unit' in status && status.unit === 'originals'
  const start = isReadbackOriginals ? READBACK_ORIGINALS_START : MILESTONES[status.phase]
  const itemRatio = 'processedItems' in status ? startupProgressRatio(status.processedItems, status.totalItems) : undefined
  const ratio = startupProgressRatio(status.processedBytes, status.totalBytes) ?? itemRatio
  if (ratio !== undefined) {
    const end =
      status.phase === 'readback' && !isReadbackOriginals
        ? READBACK_ORIGINALS_START
        : STAGE_NEXT_TICKS[status.phase]
    return {
      status,
      position: Math.max(previous.position, start + ratio * (end - start)),
      // 当子阶段计数到顶（如 208/208）但尚未切换下一阶段时恢复流动指示，避免收尾工作期间界面看似假死。
      active: ratio >= 1,
    }
  }
  // interrupted-commit recovery may read back, then re-enter apply; keep the fill but report the real work.
  return { status, position: Math.max(previous.position, start), active: true }
}

// Separate from the progress reporter: only successful startup permission may fill the bar.
export const completeStartupProgress = (): StartupProgressSnapshot => ({ status: { phase: 'ready' }, position: 1, active: false })
