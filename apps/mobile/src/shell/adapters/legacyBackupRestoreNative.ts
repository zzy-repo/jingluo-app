import type { LegacyBackupDatabasePublication } from '@jingluo/contracts/migration'
import { applySqliteSchema } from '@jingluo/infrastructure/storage/sqlite/dbSchema'
import { createExpoSqliteDriver, SQLITE_DRIVER_USER_VERSION } from '@jingluo/infrastructure/storage/sqlite/expoSqliteDriver'
import type { TargetDatabasePort, TargetDatabaseState } from '../firstRunChoice.js'
import type { LegacyBackupRestorer } from './legacyBackupBootPort.js'
import { migrateLegacySourceToMainOnNative } from './migrationBridgeSqlite.js'
import type { SqliteDriverPort } from '@jingluo/infrastructure/storage/sqlite'
import type { ContentStoreBinding } from '@jingluo/infrastructure/storage/sqlite/repository'

export const LEGACY_FAILED_AUTO_BACKUP_KEY = 'jingluo.first-run.failed-auto-backup.v1'
export const LEGACY_FAILED_AUTO_BACKUP_COOLDOWN_MS = 6 * 60 * 60_000

export type FailedAutoBackupStore = {
  readonly read: () => Promise<string | null>
  readonly write: (value: string) => Promise<void>
  readonly remove: () => Promise<void>
}

export type FailedAutoBackupRecord = {
  readonly capturedAt: number
  readonly archiveSha256: string
  readonly attachmentsSha256: string | null
  readonly buildId: string
  readonly reason: string
  readonly failedAt: number
}

const isDeterministicBackupFailure = (reason: string): boolean => {
  if (reason === 'backup-session-count-mismatch' || reason === 'backup-publish-failed') {
    return true
  }
  if (!reason.startsWith('backup-import-')) {
    return false
  }
  return (
    reason !== 'backup-import-insufficient-space' &&
    reason !== 'backup-import-interrupted' &&
    reason !== 'backup-import-unknown'
  )
}

const readFailedAutoBackup = async (store: FailedAutoBackupStore | undefined): Promise<FailedAutoBackupRecord | null> => {
  if (store === undefined) return null
  try {
    const raw = await store.read()
    if (typeof raw !== 'string' || raw.length === 0) return null
    const parsed: unknown = JSON.parse(raw)
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return null
    const record = parsed as Record<string, unknown>
    if (
      typeof record.capturedAt !== 'number' ||
      !Number.isSafeInteger(record.capturedAt) ||
      record.capturedAt <= 0 ||
      typeof record.archiveSha256 !== 'string' ||
      record.archiveSha256.length === 0 ||
      (record.attachmentsSha256 !== null && typeof record.attachmentsSha256 !== 'string') ||
      typeof record.buildId !== 'string' ||
      typeof record.reason !== 'string' ||
      typeof record.failedAt !== 'number' ||
      !Number.isSafeInteger(record.failedAt) ||
      record.failedAt <= 0
    ) {
      return null
    }
    return {
      capturedAt: record.capturedAt,
      archiveSha256: record.archiveSha256,
      attachmentsSha256: record.attachmentsSha256,
      buildId: record.buildId,
      reason: record.reason,
      failedAt: record.failedAt,
    }
  } catch {
    return null
  }
}

const unknown = (): TargetDatabaseState => ({ status: 'unknown', sessionCount: null, detail: '无法核验主库状态' })
const countOf = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
const present = (count: number): TargetDatabaseState => count === 0
  ? { status: 'empty', sessionCount: null, detail: '主库已核验，没有会话' }
  : { status: 'has-sessions', sessionCount: count, detail: '主库已核验' }

export const createNativeLegacyBackupRestore = (input: {
  directory: string | undefined
  databaseName: string
  native: Partial<LegacyBackupDatabasePublication> & { inspectMainDatabase?: (path: string, version: number) => Promise<unknown> }
  scopeId: string
  openStage?: (options: { directory: string; databaseName: string }) => Promise<SqliteDriverPort>
  objects?: ContentStoreBinding
  freeBytes?: () => Promise<number>
  fallbackUsableSpaceBytes?: () => Promise<number | null> | number | null
  onTargetPhase?: Parameters<typeof migrateLegacySourceToMainOnNative>[0]['onTargetPhase']
  onTargetProgress?: Parameters<typeof migrateLegacySourceToMainOnNative>[0]['onTargetProgress']
  failedBackupStore?: FailedAutoBackupStore
  buildId?: string
  now?: () => number
  failedBackupCooldownMs?: number
}): LegacyBackupRestorer & {
  target: TargetDatabasePort
  shouldAttemptAutoRestore: (capturedAt: number | null) => Promise<boolean>
} => {
  const { directory, databaseName, native } = input
  const clock = input.now ?? Date.now
  const buildId = input.buildId ?? ''
  const cooldownMs = Math.max(0, Math.floor(input.failedBackupCooldownMs ?? LEGACY_FAILED_AUTO_BACKUP_COOLDOWN_MS))
  const path = directory?.startsWith('/') === true && databaseName === 'jingluo-main.db'
    ? `${directory.replace(/\/+$/, '')}/${databaseName}` : undefined
  const recordFailureIfDeterministic = async (
    capturedAt: number,
    archiveSha256: string,
    attachmentsSha256: string | null,
    reason: string,
  ): Promise<void> => {
    if (input.failedBackupStore === undefined || !isDeterministicBackupFailure(reason)) return
    const record: FailedAutoBackupRecord = {
      capturedAt,
      archiveSha256,
      attachmentsSha256,
      buildId,
      reason,
      failedAt: clock(),
    }
    try {
      await input.failedBackupStore.write(JSON.stringify(record))
    } catch {
      // Advisory backoff must never mask the primary restore outcome.
    }
  }
  const target: TargetDatabasePort = {
    inspect: async () => {
      if (path === undefined) return unknown()
      try {
        if (native.inspectBackupRestoreTarget === undefined) {
          const count = await native.inspectMainDatabase?.(path, SQLITE_DRIVER_USER_VERSION)
          return countOf(count) ? present(count) : unknown()
        }
        const raw = await native.inspectBackupRestoreTarget(path, SQLITE_DRIVER_USER_VERSION)
        if (raw === 'absent') return { status: 'absent', sessionCount: null, detail: '主库文件不存在' }
        if (raw === 'receipt-invalid') return { ...unknown(), backupRecoveryInvalid: true }
        if (countOf(raw)) return present(raw)
        if (raw !== null && typeof raw === 'object' && 'capturedAt' in raw && 'sessionCount' in raw && 'restoredCount' in raw &&
          countOf(raw.capturedAt) && raw.capturedAt > 0 && countOf(raw.sessionCount) && countOf(raw.restoredCount)) {
          return { ...present(raw.sessionCount), backupRecovery: { capturedAt: raw.capturedAt, sessionCount: raw.restoredCount } }
        }
      } catch {
        // Any I/O, permission or schema failure is not absence.
      }
      return unknown()
    },
  }
  return {
    target,
    shouldAttemptAutoRestore: async (capturedAt) => {
      if (capturedAt === null || !countOf(capturedAt) || capturedAt <= 0) return true
      const failed = await readFailedAutoBackup(input.failedBackupStore)
      if (failed === null) return true
      if (failed.capturedAt !== capturedAt || failed.buildId !== buildId) return true
      const nowMs = clock()
      return !(nowMs >= failed.failedAt && nowMs - failed.failedAt < cooldownMs)
    },
    canRestore: () => path !== undefined && native.inspectBackupRestoreTarget !== undefined &&
      native.createBackupRestoreStage !== undefined && native.publishBackupRestoreStage !== undefined &&
      native.discardBackupRestoreStage !== undefined,
    restore: async (backup) => {
      const digest = backup.summary.archiveSha256
      if (directory === undefined || path === undefined || digest === undefined ||
          native.createBackupRestoreStage === undefined || native.publishBackupRestoreStage === undefined ||
          native.discardBackupRestoreStage === undefined) {
        return { status: 'failed', reason: 'backup-restore-unavailable' }
      }
      if ((await target.inspect()).status !== 'absent') return { status: 'failed', reason: 'backup-target-not-absent' }
      const capturedAt = backup.backupTime.epochMs
      const attachmentsSha256 = backup.summary.attachmentsSha256 ?? null
      let stage: string | undefined
      try {
        stage = await native.createBackupRestoreStage(path)
        if (!/^\.jingluo-restore-[a-zA-Z0-9-]+\.db$/.test(stage)) throw new Error('invalid-stage-name')
        const driver = await (input.openStage ?? createExpoSqliteDriver)({ directory, databaseName: stage })
        try {
          await applySqliteSchema(driver, { now: Date.now })
          const migration = await migrateLegacySourceToMainOnNative({
            driver, source: backup.source, settings: { readAll: async () => ({}) }, scopeId: input.scopeId,
            ...(input.objects === undefined ? {} : { objects: input.objects }),
            ...(input.freeBytes === undefined ? {} : { freeBytes: input.freeBytes }),
            ...(input.fallbackUsableSpaceBytes === undefined ? {} : { fallbackUsableSpaceBytes: input.fallbackUsableSpaceBytes }),
            ...(input.onTargetPhase === undefined ? {} : { onTargetPhase: input.onTargetPhase }),
            ...(input.onTargetProgress === undefined ? {} : { onTargetProgress: input.onTargetProgress }),
          })
          if (migration.status !== 'migrated') {
            const reason = `backup-import-${migration.status === 'already-migrated' ? 'unexpected-existing-stage' : migration.code}`
            await recordFailureIfDeterministic(capturedAt, digest, attachmentsSha256, reason)
            return { status: 'failed', reason }
          }
          const sqliteCount = (await (await driver.prepare('SELECT count(*) AS n FROM sessions')).get())?.n
          if (sqliteCount !== backup.counts.sessions) {
            const reason = 'backup-session-count-mismatch'
            await recordFailureIfDeterministic(capturedAt, digest, attachmentsSha256, reason)
            return { status: 'failed', reason }
          }

          // The reused import engine's progress is not a receipt for live legacy migration.
          // Remove its private working state and record only the point-in-time recovery.
          await driver.transaction(async (txn) => {
            for (const table of ['bridge_journal', 'bridge_stg_rows', 'bridge_stg_originals', 'bridge_stg_meta']) {
              await txn.exec(`DROP TABLE ${table}`)
            }
            await txn.exec(`CREATE TABLE legacy_backup_recovery_v1 (
              singleton INTEGER PRIMARY KEY CHECK (singleton = 1), set_id TEXT NOT NULL,
              archive_sha256 TEXT NOT NULL, attachments_sha256 TEXT, captured_at INTEGER NOT NULL,
              session_count INTEGER NOT NULL
            )`)
            await (await txn.prepare('INSERT INTO legacy_backup_recovery_v1 VALUES (1, ?, ?, ?, ?, ?)')).run([
              backup.setId, digest, attachmentsSha256, capturedAt, backup.counts.sessions,
            ])
          })
        } finally {
          await driver.close()
        }
        await native.publishBackupRestoreStage(path, stage, SQLITE_DRIVER_USER_VERSION)
        try {
          await input.failedBackupStore?.remove()
        } catch {
          // Advisory cleanup only.
        }
        return { status: 'restored', capturedAt, sessionCount: backup.counts.sessions, omittedAfterBackup: null }
      } catch {
        const reason = 'backup-publish-failed'
        await recordFailureIfDeterministic(capturedAt, digest, attachmentsSha256, reason)
        return { status: 'failed', reason }
      } finally {
        if (stage !== undefined) await native.discardBackupRestoreStage(path, stage).catch(() => undefined)
      }
    },
  }
}
