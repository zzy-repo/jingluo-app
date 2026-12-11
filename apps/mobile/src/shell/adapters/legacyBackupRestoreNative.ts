import type { LegacyBackupDatabasePublication } from '@jingluo/contracts/migration'
import { applySqliteSchema } from '@jingluo/infrastructure/storage/sqlite/dbSchema'
import { createExpoSqliteDriver, SQLITE_DRIVER_USER_VERSION } from '@jingluo/infrastructure/storage/sqlite/expoSqliteDriver'
import type { TargetDatabasePort, TargetDatabaseState } from '../firstRunChoice.js'
import type { LegacyBackupRestorer } from './legacyBackupBootPort.js'
import { migrateLegacySourceToMainOnNative } from './migrationBridgeSqlite.js'
import type { SqliteDriverPort } from '@jingluo/infrastructure/storage/sqlite'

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
  freeBytes?: () => Promise<number>
}): LegacyBackupRestorer & { target: TargetDatabasePort } => {
  const { directory, databaseName, native } = input
  const path = directory?.startsWith('/') === true && databaseName === 'jingluo-main.db'
    ? `${directory.replace(/\/+$/, '')}/${databaseName}` : undefined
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
      let stage: string | undefined
      try {
        stage = await native.createBackupRestoreStage(path)
        if (!/^\.jingluo-restore-[a-zA-Z0-9-]+\.db$/.test(stage)) throw new Error('invalid-stage-name')
        const driver = await (input.openStage ?? createExpoSqliteDriver)({ directory, databaseName: stage })
        try {
          await applySqliteSchema(driver, { now: Date.now })
          const migration = await migrateLegacySourceToMainOnNative({
            driver, source: backup.source, settings: { readAll: async () => ({}) }, scopeId: input.scopeId,
            ...(input.freeBytes === undefined ? {} : { freeBytes: input.freeBytes }),
          })
          if (migration.status !== 'migrated') return { status: 'failed', reason: `backup-import-${migration.status === 'already-migrated' ? 'unexpected-existing-stage' : migration.code}` }
          const sqliteCount = (await (await driver.prepare('SELECT count(*) AS n FROM sessions')).get())?.n
          if (sqliteCount !== backup.counts.sessions) return { status: 'failed', reason: 'backup-session-count-mismatch' }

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
              backup.setId, digest, backup.summary.attachmentsSha256 ?? null, capturedAt, backup.counts.sessions,
            ])
          })
        } finally {
          await driver.close()
        }
        await native.publishBackupRestoreStage(path, stage, SQLITE_DRIVER_USER_VERSION)
        return { status: 'restored', capturedAt, sessionCount: backup.counts.sessions, omittedAfterBackup: null }
      } catch {
        return { status: 'failed', reason: 'backup-publish-failed' }
      } finally {
        if (stage !== undefined) await native.discardBackupRestoreStage(path, stage).catch(() => undefined)
      }
    },
  }
}
