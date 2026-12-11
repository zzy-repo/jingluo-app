import { bridge } from '@jingluo/infrastructure/migration'
import { createSha256Stream, sha256Hex } from '@jingluo/infrastructure/crypto/sha256'
import type { FilePort } from '@jingluo/contracts/files'
import { prepareSealedLegacyUnits } from './legacyIdbBusinessStage.js'
import { sweepInterruptedLegacyOriginals } from './legacyIdbOriginalPublish.js'
import { createExpoSqliteDriver } from '@jingluo/infrastructure/storage/sqlite/expoSqliteDriver'
import { dryRunLegacyStagedConsumer } from './legacyIdbStagedDryRun.js'
import type { LegacyTransferProgress } from './legacyIdbNativeStage.js'

type ReportTransfer = (progress: LegacyTransferProgress) => void

export async function prepareOversizeLegacyStartup(
  native: Parameters<typeof prepareSealedLegacyUnits>[0]['native'],
  source: Parameters<typeof prepareSealedLegacyUnits>[0]['source'],
  files: FilePort,
  onPhase?: (phase: 'open-staging' | 'clean-staging' | 'initialize-staging' | 'consume-source' | 'close-staging') => void,
  report?: ReportTransfer,
) {
  onPhase?.('open-staging')
  // The staging connection is private; only sealed original files survive a process stop.
  const driver = await createExpoSqliteDriver({ databaseName: ':memory:' })
  const clean = () => sweepInterruptedLegacyOriginals(files, { readMeta: async () => undefined })
  try {
    onPhase?.('clean-staging')
    await clean()
    onPhase?.('initialize-staging')
    const staging = await bridge.createSqliteStaging(driver)
    onPhase?.('consume-source')
    const hash = createSha256Stream()
    const encoder = new TextEncoder()
    const attempt = sha256Hex(encoder.encode(`${Date.now()}:${Math.random()}`)).slice(0, 36)
    const checksum = { sha256: async (bytes: Uint8Array) => sha256Hex(bytes) }
    const prepared = await prepareSealedLegacyUnits({ native, source, files, attempt,
      staging,
      digest: { update: (frame) => hash.update(encoder.encode(frame)), finish: () => hash.digest() },
      ...(report === undefined ? {} : { progress: report }),
    }, checksum)
    onPhase?.('close-staging')
    return { ...prepared, checksum, clean }
  } catch (error) {
    await clean().catch(() => undefined)
    throw error
  } finally {
    await driver.close()
  }
}

/** An isolated acceptance build may exercise the verified native stream, never publish it. */
export async function auditOversizeLegacyStartup(
  native: Parameters<typeof dryRunLegacyStagedConsumer>[0]['native'],
  source: Parameters<typeof dryRunLegacyStagedConsumer>[0]['source'],
  report?: ReportTransfer,
): Promise<void> {
  const driver = await createExpoSqliteDriver({ databaseName: 'legacy-staged-audit-only.db' })
  try {
    const hash = createSha256Stream()
    const encoder = new TextEncoder()
    await dryRunLegacyStagedConsumer({ native, source, staging: await bridge.createSqliteStaging(driver),
      digest: { update: (frame) => hash.update(encoder.encode(frame)), finish: () => hash.digest() },
      ...(report === undefined ? {} : { progress: report }),
    })
  } finally {
    await driver.close()
  }
}
