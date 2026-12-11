/**
 * DataProtectionPort 的 fake 实现：内存快照表 + 脚本化失败。
 *
 * 编排（票据、一次性、抛出）来自 dataProtectionPortCore —— 与 Web 实现同一份代码，
 * 这里只提供后端。`failNextRestore()` 复现「底层恢复失败」：门面必须抛
 * `restore-failed`（带 phase / 回滚点），不能把 `{ ok: false }` 原样交给界面。
 */
import { createDataProtectionCore } from '../../../apps/mobile/src/infrastructure/platform/dataProtectionPortCore.js'
import type {
  ArchiveBackend,
  DataProtectionPort,
  RestorePreviewSummary,
  SnapshotBackend,
  SnapshotSummary,
} from '../../../apps/mobile/src/infrastructure/platform/dataProtectionPort.js'
import { DataProtectionError } from '../../../apps/mobile/src/infrastructure/platform/dataProtectionPort.js'

export type FakeSnapshotSeed = {
  snapshotId: string
  sessions?: number
  files?: number
  operation?: string
  protected?: boolean
}

export type FakeDataProtectionOptions = {
  /** false = 没有快照后端（能力 blocked） */
  snapshotAvailable?: boolean
  /** false = 没有归档后端（归档能力 blocked） */
  archiveAvailable?: boolean
  seeds?: readonly FakeSnapshotSeed[]
}

export type FakeDataProtectionPort = DataProtectionPort & {
  /** 下一次 restore 失败（默认停在 verify-staged，并带一个回滚点） */
  failNextRestore(phase?: string): void
  /** 下一次 preview 抛错（模拟快照读不出来） */
  failNextPreview(): void
  readonly restoreCalls: readonly string[]
  readonly protectedIds: readonly string[]
}

const summaryOf = (seed: FakeSnapshotSeed): SnapshotSummary => ({
  snapshotId: seed.snapshotId,
  generation: 1,
  createdAt: 0,
  operation: seed.operation ?? 'guard-snapshot',
  protected: seed.protected === true,
  sessions: seed.sessions ?? 1,
  files: seed.files ?? 0,
  objects: (seed.sessions ?? 1) + (seed.files ?? 0),
  missing: 0,
  bytes: 128,
  valid: true,
  invalidReasons: [],
})

export const createFakeDataProtectionPort = (
  options: FakeDataProtectionOptions = {}
): FakeDataProtectionPort => {
  const snapshotAvailable = options.snapshotAvailable !== false
  const seeds: FakeSnapshotSeed[] = [...(options.seeds ?? [{ snapshotId: 'snap-1' }])]
  let restoreFailure: string | null = null
  let previewBroken = false
  const restoreCalls: string[] = []
  const protectedIds: string[] = []
  const find = (snapshotId: string): FakeSnapshotSeed => {
    const seed = seeds.find((item) => item.snapshotId === snapshotId)
    if (seed === undefined) {
      // 快照不存在 ≡ 读不出来，不是「空快照」：明确抛
      throw new DataProtectionError('restore-failed', `fake: 没有这一代快照 ${snapshotId}`, {
        phase: 'preview',
        code: 'snapshot-not-found',
      })
    }
    return seed
  }
  const snapshot: SnapshotBackend | null = snapshotAvailable
    ? {
        list: async () => seeds.map(summaryOf),
        preview: async (snapshotId): Promise<RestorePreviewSummary> => {
          if (previewBroken) {
            throw new DataProtectionError('restore-failed', 'fake: 快照读不出来', {
              phase: 'preview',
              code: 'manifest-unreadable',
            })
          }
          const seed = find(snapshotId)
          return {
            snapshotId,
            sessions: seed.sessions ?? 1,
            files: seed.files ?? 0,
            missing: 0,
            diff: { sessions: { added: 0, removed: 0, changed: 1, same: 0 }, files: { added: 0, removed: 0, changed: 0, same: 0 } },
          }
        },
        setProtected: async (snapshotId, value) => {
          find(snapshotId)
          if (value) {
            protectedIds.push(snapshotId)
          } else {
            const index = protectedIds.indexOf(snapshotId)
            if (index >= 0) {
              protectedIds.splice(index, 1)
            }
          }
        },
        restore: async (snapshotId) => {
          find(snapshotId)
          restoreCalls.push(snapshotId)
          if (restoreFailure !== null) {
            return {
              ok: false,
              phase: restoreFailure,
              code: 'staged-verify-failed',
              detail: 'fake: 暂存区对账失败（正式数据未动）',
              rollbackPointIds: ['snap-rollback-1'],
            }
          }
          const seed = find(snapshotId)
          return {
            ok: true,
            rollbackPointIds: ['snap-rollback-1'],
            restored: { sessions: seed.sessions ?? 1, files: seed.files ?? 0, missingFiles: 0 },
          }
        },
      }
    : null
  const archive: ArchiveBackend | null =
    options.archiveAvailable === false
      ? null
      : {
          exportArchive: async () => ({ fileName: 'deepseek_data-fake.zip', bytes: 1024 }),
          importArchive: async (file) => ({ sessions: file.size }),
        }
  const port = createDataProtectionCore({ snapshot, archive })
  return Object.assign(port, {
    failNextRestore(phase = 'verify-staged') {
      restoreFailure = phase
    },
    failNextPreview() {
      previewBroken = true
    },
    get restoreCalls() {
      return restoreCalls
    },
    get protectedIds() {
      return protectedIds
    },
  })
}
