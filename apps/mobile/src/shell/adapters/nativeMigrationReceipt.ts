import { boot, bridge } from '@jingluo/infrastructure/migration'
import type { SqliteDriverPort } from '@jingluo/infrastructure/storage/sqlite'
import type { TargetDatabaseState } from '../firstRunChoice.js'
import { LEGACY_MIGRATION_ENGINE_VERSION, LEGACY_MIGRATION_MARKER_SCHEMA, LEGACY_MIGRATION_MARKER_VERSION, type LegacyMigrationMarkerRead, type LegacyMigrationMarkerStore } from './legacyMigrationBridge.js'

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

/**
 * Inspect an already-verified `jingluo-main.db` for an intact `bridge_journal` + `bridge_stg_meta`
 * migration commit witness. Used to self-heal when `SecureStore` loses or cannot decrypt
 * `LEGACY_MIGRATION_MARKER_KEY` (e.g. after Huawei Phone Clone onto a new device/HarmonyOS NEXT).
 */
export const readVerifiedBridgeCommitFromExistingDb = async (
  driver: SqliteDriverPort,
): Promise<{
  readonly sourceVersion: number
  readonly targetSchemaVersion: number
  readonly attemptId: string
  readonly committedAt: number
} | null> => {
  try {
    const checkTable = await driver.prepare(
      "SELECT count(*) AS n FROM sqlite_master WHERE type = 'table' AND name IN ('bridge_journal', 'bridge_stg_meta')",
    )
    const tableRow = await checkTable.get([])
    if (Number(tableRow?.n ?? 0) < 2) return null

    const journalStore = await bridge.createSqliteBridgeJournalStore(driver, { ensureSchema: false })
    const journal = await bridge.readBridgeJournal(journalStore)
    const last = journal.kind === 'ok' ? bridge.lastBridgeAttempt(journal.journal) : undefined
    if (last === undefined || !Number.isSafeInteger(last.sourceVersion) || last.sourceVersion <= 0) {
      return null
    }
    const { committedAt } = await readVerifiedNativeBridgeCommit(driver, {
      sourceVersion: last.sourceVersion,
      markerAttemptId: last.attemptId,
    })
    return {
      sourceVersion: last.sourceVersion,
      targetSchemaVersion: last.targetVersion,
      attemptId: last.attemptId,
      committedAt: Number(committedAt),
    }
  } catch {
    return null
  }
}

/**
 * Wrap `LegacyMigrationMarkerStore` so that if `SecureStore` cannot read the marker (`read-failed`,
 * `absent`, or `invalid` after Phone Clone Keystore reset), a verified `jingluo-main.db` containing
 * an intact `bridge_journal` + `bridge_stg_meta` commit witness is trusted and used to self-heal `SecureStore`.
 */
export const withSqliteBackedMigrationMarker = (options: {
  readonly marker: LegacyMigrationMarkerStore
  readonly inspectTarget: () => Promise<TargetDatabaseState>
  readonly openExistingDriver: () => Promise<SqliteDriverPort>
}): LegacyMigrationMarkerStore => ({
  read: async (): Promise<LegacyMigrationMarkerRead> => {
    const primary = await options.marker.read()
    if (primary.status === 'migrated') return primary
    try {
      const target = await options.inspectTarget()
      if (target.status !== 'has-sessions' && target.status !== 'empty') return primary
      const driver = await options.openExistingDriver()
      let witness: Awaited<ReturnType<typeof readVerifiedBridgeCommitFromExistingDb>> = null
      try {
        witness = await readVerifiedBridgeCommitFromExistingDb(driver)
      } finally {
        await driver.close().catch(() => undefined)
      }
      if (witness === null) return primary
      if (primary.status === 'read-failed' || primary.status === 'invalid') {
        await options.marker.clear().catch(() => undefined)
      }
      const healed = await options.marker
        .commit({
          sourceVersion: witness.sourceVersion,
          targetSchemaVersion: witness.targetSchemaVersion,
          attemptId: witness.attemptId,
        })
        .catch(() => null)
      if (healed !== null && healed.status === 'migrated') {
        return healed
      }
      return {
        status: 'migrated',
        detail: `已从主库迁移账本自愈确认（v${witness.sourceVersion} → v${witness.targetSchemaVersion}，attempt=${witness.attemptId}）`,
        marker: {
          schema: LEGACY_MIGRATION_MARKER_SCHEMA,
          markerVersion: LEGACY_MIGRATION_MARKER_VERSION,
          engineVersion: LEGACY_MIGRATION_ENGINE_VERSION,
          sourceVersion: witness.sourceVersion,
          targetSchemaVersion: witness.targetSchemaVersion,
          completedAt: witness.committedAt,
          attemptId: witness.attemptId,
          state: 'committed',
          verified: true,
        },
      }
    } catch {
      return primary
    }
  },
  commit: (input) => options.marker.commit(input),
  clear: () => options.marker.clear(),
})

/**
 * Inspect an already-populated `jingluo-main.db` (`status === 'has-sessions'`) to verify that it
 * has NO `bridge_journal` or `bridge_stg_meta` migration tables left from an unfinished or tampered
 * legacy bridge attempt. When `true`, the sessions in `jingluo-main.db` were established directly
 * (normal usage, manual backup import, or isolated workspace merge), so routine cold starts can
 * safely open the primary database without spawning a hidden WebView to re-probe legacy IndexedDB.
 */
export const canBypassLegacyWebViewRecheckForPopulatedDb = async (
  driver: SqliteDriverPort,
): Promise<boolean> => {
  try {
    const checkTables = await driver.prepare(
      "SELECT count(*) AS n FROM sqlite_master WHERE type = 'table' AND name IN ('bridge_journal', 'bridge_stg_meta')",
    )
    const row = await checkTables.get([])
    return Number(row?.n ?? 0) === 0
  } catch {
    return false
  }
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
