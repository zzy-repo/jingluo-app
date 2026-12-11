import { boot, bridge } from '@jingluo/infrastructure/migration'
import type { SqliteDriverPort } from '@jingluo/infrastructure/storage/sqlite'
import type { LegacyMigrationMarkerStore } from './legacyMigrationBridge.js'

type ExpectedAttempt = { readonly sourceVersion: number; readonly markerAttemptId?: string }

export const readVerifiedNativeBridgeCommit = async (driver: SqliteDriverPort, expected: ExpectedAttempt) => {
  const journalStore = await bridge.createSqliteBridgeJournalStore(driver, { ensureSchema: false })
  const staging = await bridge.createSqliteStaging(driver, { ensureSchema: false })
  const journal = await bridge.readBridgeJournal(journalStore)
  const last = journal.kind === 'ok' ? bridge.lastBridgeAttempt(journal.journal) : undefined
  const keys = bridge.STAGING_META_KEYS
  const committedAt = await staging.readMeta(keys.committedAt)
  // Staging is committed before the main transaction. The terminal journal entry follows main-store readback.
  if (last === undefined || journal.kind !== 'ok' || !bridge.bridgeCompletionStatus(journal.journal).migrated ||
      last.sourceVersion !== expected.sourceVersion || last.targetVersion !== boot.TARGET_SCHEMA_VERSION ||
      (expected.markerAttemptId !== undefined && last.attemptId !== expected.markerAttemptId) ||
      !committedAt || !Number.isSafeInteger(Number(committedAt)) || String(Number(committedAt)) !== committedAt || Number(committedAt) < 0 ||
      await staging.readMeta(keys.migratedFrom) !== String(last.sourceVersion) ||
      await staging.readMeta(keys.targetSchema) !== String(last.targetVersion) ||
      !last.sourceFingerprint || await staging.readMeta(keys.sourceFingerprint) !== last.sourceFingerprint) {
    throw new Error('native-bridge-commit-unverified：迁移完成账与本机 SQLite 提交见证不一致，拒绝启动')
  }
  return { last, committedAt, staging }
}

export const commitVerifiedNativeMigrationReceipt = async (
  driver: SqliteDriverPort,
  expected: ExpectedAttempt,
  marker: LegacyMigrationMarkerStore,
) => {
  const { last } = await readVerifiedNativeBridgeCommit(driver, expected)
  await marker.commit({
    sourceVersion: last.sourceVersion,
    targetSchemaVersion: last.targetVersion,
    attemptId: last.attemptId,
  })
  // An acknowledged write is not proof of persistence. Also accept a concurrent
  // commit only if the durable receipt belongs to this exact attempt.
  const existing = await marker.read()
  if (existing.status !== 'migrated' || existing.marker?.attemptId !== last.attemptId ||
      existing.marker.sourceVersion !== last.sourceVersion || existing.marker.targetSchemaVersion !== last.targetVersion) {
    throw new Error('native-bridge-receipt-readback-failed')
  }
  return { sourceVersion: last.sourceVersion, markerAttemptId: last.attemptId }
}
