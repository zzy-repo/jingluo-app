import { bridge } from '@jingluo/infrastructure/migration'
import { createSha256Stream, sha256Hex } from '@jingluo/infrastructure/crypto/sha256'
import type { FilePort } from '@jingluo/contracts/files'
import { prepareSealedLegacyUnits } from './legacyIdbBusinessStage.js'
import { sweepInterruptedLegacyOriginals } from './legacyIdbOriginalPublish.js'
import {
  createExpoSqliteDriver,
  deleteTemporaryExpoSqliteDatabase,
  type ExpoSqliteDriverOptions,
} from '@jingluo/infrastructure/storage/sqlite/expoSqliteDriver'
import type { SqliteDriverPort } from '@jingluo/infrastructure/storage/sqlite'
import { dryRunLegacyStagedConsumer } from './legacyIdbStagedDryRun.js'
import type { LegacyTransferProgress } from './legacyIdbNativeStage.js'

type ReportTransfer = (progress: LegacyTransferProgress) => void

export const LEGACY_STAGED_STARTUP_TEMP_DB = 'legacy-staged-startup.db'
export const LEGACY_STAGED_AUDIT_TEMP_DB = 'legacy-staged-audit-only.db'

export type OversizeLegacyStartupDriverHooks = {
  readonly openDriver?: (options: ExpoSqliteDriverOptions) => Promise<SqliteDriverPort>
  readonly deleteTempDatabase?: (databaseName: string) => Promise<void>
  /** Optional bounded per-frame / initial stall timeout override for `native.open` (e.g. cold-start reprobe). */
  readonly openTimeoutMs?: number
}

const configureBoundedTempStaging = async (driver: SqliteDriverPort): Promise<void> => {
  // Bound SQLite page cache (~2 MiB) and spill temp B-trees to disk instead of C++ native heap.
  await driver.exec('PRAGMA synchronous = NORMAL')
  await driver.exec('PRAGMA temp_store = FILE')
  await driver.exec('PRAGMA cache_size = -2048')
}

const resetDisposableStagingTables = async (driver: SqliteDriverPort): Promise<void> => {
  await driver.exec('DELETE FROM bridge_stg_rows')
  await driver.exec('DELETE FROM bridge_stg_originals')
  await driver.exec('DELETE FROM bridge_stg_meta')
}

export async function prepareOversizeLegacyStartup(
  native: Parameters<typeof prepareSealedLegacyUnits>[0]['native'],
  source: Parameters<typeof prepareSealedLegacyUnits>[0]['source'],
  files: FilePort,
  onPhase?: (phase: 'open-staging' | 'clean-staging' | 'initialize-staging' | 'consume-source' | 'close-staging') => void,
  report?: ReportTransfer,
  hooks?: OversizeLegacyStartupDriverHooks,
) {
  const openDriver = hooks?.openDriver ?? createExpoSqliteDriver
  const removeTempDb = hooks?.deleteTempDatabase ?? ((name: string) => deleteTemporaryExpoSqliteDatabase(name))
  const openTimeoutMs = hooks?.openTimeoutMs
  const effectiveNative: Parameters<typeof prepareSealedLegacyUnits>[0]['native'] =
    openTimeoutMs !== undefined && Number.isSafeInteger(openTimeoutMs) && openTimeoutMs > 0
      ? {
          ...native,
          open: (opts) => native.open({ ...opts, timeoutMs: Math.min(opts.timeoutMs, openTimeoutMs) }),
        }
      : native
  onPhase?.('open-staging')
  // Remove any leftover temp file from a previously killed boot before opening a fresh file-backed staging DB.
  await removeTempDb(LEGACY_STAGED_STARTUP_TEMP_DB).catch(() => undefined)
  const driver = await openDriver({ databaseName: LEGACY_STAGED_STARTUP_TEMP_DB })
  let driverClosed = false
  const closeAndDeleteTempDb = async () => {
    if (!driverClosed) {
      driverClosed = true
      await driver.close().catch(() => undefined)
    }
    await removeTempDb(LEGACY_STAGED_STARTUP_TEMP_DB).catch(() => undefined)
  }
  const cleanOriginals = () => sweepInterruptedLegacyOriginals(files, { readMeta: async () => undefined })
  const clean = async () => {
    await cleanOriginals()
    await removeTempDb(LEGACY_STAGED_STARTUP_TEMP_DB).catch(() => undefined)
  }
  try {
    await configureBoundedTempStaging(driver)
    onPhase?.('clean-staging')
    await cleanOriginals()
    onPhase?.('initialize-staging')
    const staging = await bridge.createSqliteStaging(driver)
    await resetDisposableStagingTables(driver)
    onPhase?.('consume-source')
    const hash = createSha256Stream()
    const encoder = new TextEncoder()
    const attempt = sha256Hex(encoder.encode(`${Date.now()}:${Math.random()}`)).slice(0, 36)
    const checksum = { sha256: async (bytes: Uint8Array) => sha256Hex(bytes) }
    const prepared = await prepareSealedLegacyUnits({ native: effectiveNative, source, files, attempt,
      staging,
      digest: { update: (frame) => hash.update(encoder.encode(frame)), finish: () => hash.digest() },
      ...(report === undefined ? {} : { progress: report }),
    }, checksum)
    onPhase?.('close-staging')
    return { ...prepared, checksum, clean }
  } catch (error) {
    await cleanOriginals().catch(() => undefined)
    throw error
  } finally {
    await closeAndDeleteTempDb()
  }
}

/** An isolated acceptance build may exercise the verified native stream, never publish it. */
export async function auditOversizeLegacyStartup(
  native: Parameters<typeof dryRunLegacyStagedConsumer>[0]['native'],
  source: Parameters<typeof dryRunLegacyStagedConsumer>[0]['source'],
  report?: ReportTransfer,
  hooks?: OversizeLegacyStartupDriverHooks,
): Promise<void> {
  const openDriver = hooks?.openDriver ?? createExpoSqliteDriver
  const removeTempDb = hooks?.deleteTempDatabase ?? ((name: string) => deleteTemporaryExpoSqliteDatabase(name))
  await removeTempDb(LEGACY_STAGED_AUDIT_TEMP_DB).catch(() => undefined)
  const driver = await openDriver({ databaseName: LEGACY_STAGED_AUDIT_TEMP_DB })
  try {
    await configureBoundedTempStaging(driver)
    const staging = await bridge.createSqliteStaging(driver)
    await resetDisposableStagingTables(driver)
    const hash = createSha256Stream()
    const encoder = new TextEncoder()
    await dryRunLegacyStagedConsumer({ native, source, staging,
      digest: { update: (frame) => hash.update(encoder.encode(frame)), finish: () => hash.digest() },
      ...(report === undefined ? {} : { progress: report }),
    })
  } finally {
    await driver.close().catch(() => undefined)
    await removeTempDb(LEGACY_STAGED_AUDIT_TEMP_DB).catch(() => undefined)
  }
}
