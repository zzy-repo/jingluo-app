/** Shared DataProtectionPort orchestration: single-use preview tokens, ok:false->throw, overwrite acknowledgement. */
import {
  DATA_PROTECTION_PORT, DataProtectionError, createConfirmToken,
  type ArchiveBackend, type ArchiveImportMode, type DataProtectionCapability, type DataProtectionPort,
  type RestoreConfirmation, type RestoreResult, type SnapshotBackend, type SnapshotSummary,
} from './dataProtectionPort.js'
import { capabilityAvailable, capabilityBlocked, requireCapability, type Capability } from '@jingluo/contracts/capability'

export type DataProtectionCoreOptions = { snapshot: SnapshotBackend | null; archive: ArchiveBackend | null }

export const createDataProtectionCore = (options: DataProtectionCoreOptions): DataProtectionPort => {
  const { snapshot, archive } = options
  const issued = new Map<string, string>()
  let issueSeq = 0
  const snapshotCapability = (): Capability =>
    snapshot === null ? capabilityBlocked('missing-bridge', '没有快照后端：本机快照列表与恢复都不可用') : capabilityAvailable()
  const archiveCapability = (): Capability =>
    archive === null ? capabilityBlocked('not-implemented', '没有归档后端：导出 / 导入不可用（快照与恢复不受影响）') : capabilityAvailable()
  const requireSnapshot = (): SnapshotBackend => {
    requireCapability(DATA_PROTECTION_PORT, snapshotCapability())
    if (snapshot === null) throw new DataProtectionError('blocked', '没有快照后端')
    return snapshot
  }
  const requireArchive = (): ArchiveBackend => {
    requireCapability(DATA_PROTECTION_PORT, archiveCapability())
    if (archive === null) throw new DataProtectionError('blocked', '没有归档后端')
    return archive
  }
  const runArchive = async <T>(what: string, task: (backend: ArchiveBackend) => Promise<T>): Promise<T> => {
    const backend = requireArchive()
    try { return await task(backend) } catch (error) {
      if (error instanceof DataProtectionError) throw error
      throw new DataProtectionError('archive-failed', `${what}失败: ${String(error)}`, { cause: error })
    }
  }
  return {
    capability: (): DataProtectionCapability => ({ snapshot: snapshotCapability(), restore: snapshotCapability(), archive: archiveCapability() }),
    listSnapshots: async (): Promise<readonly SnapshotSummary[]> => requireSnapshot().list(),
    async previewRestore(snapshotId: string): Promise<RestoreConfirmation> {
      const preview = await requireSnapshot().preview(snapshotId)
      const confirmToken = createConfirmToken(snapshotId, ++issueSeq)
      issued.set(confirmToken, snapshotId)
      return { ...preview, confirmToken }
    },
    async restore(input): Promise<RestoreResult> {
      const backend = requireSnapshot()
      const bound = issued.get(input.confirmToken)
      if (bound === undefined) {
        throw new DataProtectionError('confirm-required', '恢复必须先预览：票据不存在、已用过或来自另一次预览')
      }
      issued.delete(input.confirmToken)
      if (bound !== input.snapshotId) {
        throw new DataProtectionError('confirm-required', `票据与快照不匹配：票据对应 ${bound}，请求恢复 ${input.snapshotId}`)
      }
      const outcome = await backend.restore(input.snapshotId)
      if (!outcome.ok) {
        throw new DataProtectionError('restore-failed', `恢复失败（停在 ${outcome.phase} / ${outcome.code}）：${outcome.detail}`, {
          phase: outcome.phase, code: outcome.code, rollbackPointIds: outcome.rollbackPointIds,
        })
      }
      return { restored: true, sessions: outcome.restored.sessions, files: outcome.restored.files, rollbackPointIds: outcome.rollbackPointIds }
    },
    setProtected: async (snapshotId, value) => { await requireSnapshot().setProtected(snapshotId, value) },
    exportArchive: () => runArchive('导出归档', (b) => b.exportArchive()),
    importArchive(input) {
      return runArchive('导入归档', (backend) => {
        const rawMode = (input as { mode?: unknown }).mode
        const mode: ArchiveImportMode = rawMode === undefined ? 'overwrite' : (rawMode as ArchiveImportMode)
        if (mode !== 'merge' && mode !== 'overwrite') throw new DataProtectionError('archive-failed', `不支持的归档导入模式: ${String(rawMode)}`)
        if (mode === 'overwrite' && input.acknowledgeOverwrite !== true) {
          throw new DataProtectionError('overwrite-not-acknowledged', '覆盖型导入必须先显式确认会覆盖现有历史')
        }
        return backend.importArchive(
          input.file,
          mode === 'merge' ? { mode: 'merge', deduplicateBySessionId: true } : { mode: 'overwrite' }
        )
      })
    },
  }
}
