import { bridge } from '@jingluo/infrastructure/migration'
import { createSha256Stream, sha256Hex } from '@jingluo/infrastructure/crypto/sha256'
import type { FilePort } from '@jingluo/contracts/files'
import {
  prepareSealedLegacyUnits,
  reconstructSealedLegacyUnitsFromCheckpoint,
  type SealedLegacyCheckpointPayload,
} from './legacyIdbBusinessStage.js'
import { sweepInterruptedLegacyOriginals } from './legacyIdbOriginalPublish.js'
import { LEGACY_ORIGINAL_MANIFEST_KEY, type LegacySealedOriginal } from './legacyIdbOriginalStage.js'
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
export const LEGACY_SEALED_CHECKPOINT_PATH = 'legacy-import/checkpoint-v1.json'
const CHECKPOINT_V2_PART_PREFIX = 'legacy-import/checkpoint-v2-part-'
const CHECKPOINT_STREAM_THRESHOLD_BYTES = 4 * 1024 * 1024
const CHECKPOINT_PART_TARGET_BYTES = 2 * 1024 * 1024
const CHECKPOINT_MSG_SLICE_COUNT = 64
const STARTUP_MAX_SINGLE_ROW_BYTES = 64 * 1024 * 1024

type SealedLegacyCheckpointV2Manifest = {
  readonly format: 'jingluo.legacy-sealed-checkpoint.v2'
  readonly attempt: string
  readonly source: SealedLegacyCheckpointPayload['source']
  readonly version: number
  readonly storeNames: readonly string[]
  readonly settings: Readonly<Record<string, string>>
  readonly parts: readonly string[]
  readonly originals: readonly LegacySealedOriginal[]
}

type CheckpointV2Record =
  | { readonly k: 'r'; readonly store: string; readonly row: Record<string, unknown> }
  | { readonly k: 's'; readonly id: string; readonly row: Record<string, unknown> }
  | { readonly k: 'm'; readonly id: string; readonly messages: readonly unknown[] }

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

const formatAttemptUuid = (hex64: string): string =>
  `${hex64.slice(0, 8)}-${hex64.slice(8, 12)}-${hex64.slice(12, 16)}-${hex64.slice(16, 20)}-${hex64.slice(20, 32)}`

const writeFilePortBytes = async (files: FilePort, path: string, bytes: Uint8Array): Promise<boolean> => {
  const writePort = files as FilePort & { writeBytes?: (p: string, b: Uint8Array) => Promise<void> }
  if (typeof writePort.writeBytes === 'function') {
    await writePort.writeBytes(path, bytes)
    return true
  }
  if (typeof files.openNewWriter === 'function') {
    await files.remove(path).catch(() => undefined)
    const writer = await files.openNewWriter(path)
    await writer.write(bytes)
    await writer.close()
    return true
  }
  return false
}

const sweepCheckpointV2Parts = async (files: FilePort, keepParts?: ReadonlySet<string>): Promise<void> => {
  if (typeof files.list !== 'function') return
  const listed = await files.list('legacy-import').catch(() => [] as readonly string[])
  for (const entry of listed) {
    if (entry.startsWith(CHECKPOINT_V2_PART_PREFIX) && !keepParts?.has(entry)) {
      await files.remove(entry).catch(() => undefined)
    }
  }
}

async function rehydrateV2StoresFromParts(
  files: FilePort,
  manifest: SealedLegacyCheckpointV2Manifest,
): Promise<SealedLegacyCheckpointPayload | null> {
  if (!Array.isArray(manifest.parts)) return null
  const storesMap = new Map<string, Record<string, unknown>[]>()
  const sessionById = new Map<string, Record<string, unknown>>()
  for (const name of manifest.storeNames) {
    storesMap.set(name, [])
  }
  const decoder = new TextDecoder('utf-8', { fatal: true })
  for (const partPath of manifest.parts) {
    if (typeof partPath !== 'string' || !partPath.startsWith(CHECKPOINT_V2_PART_PREFIX)) {
      return null
    }
    if (typeof files.exists === 'function' && !(await files.exists(partPath))) {
      return null
    }
    const rawPart = await files.readBytes(partPath)
    const text = decoder.decode(rawPart)
    let lineStart = 0
    while (lineStart < text.length) {
      const nl = text.indexOf('\n', lineStart)
      const line = (nl === -1 ? text.slice(lineStart) : text.slice(lineStart, nl)).trim()
      lineStart = nl === -1 ? text.length : nl + 1
      if (line.length === 0) continue
      const rec = JSON.parse(line) as CheckpointV2Record
      if (rec.k === 'r') {
        const list = storesMap.get(rec.store)
        if (!list || !rec.row || typeof rec.row !== 'object' || Array.isArray(rec.row)) return null
        list.push(rec.row)
      } else if (rec.k === 's') {
        const list = storesMap.get('sessions')
        if (!list || typeof rec.id !== 'string' || !rec.row || typeof rec.row !== 'object' || Array.isArray(rec.row)) {
          return null
        }
        const messages = Array.isArray(rec.row.messages) ? [...rec.row.messages] : []
        const sessionObj: Record<string, unknown> = { ...rec.row, messages }
        list.push(sessionObj)
        sessionById.set(rec.id, sessionObj)
      } else if (rec.k === 'm') {
        const target = sessionById.get(rec.id)
        if (!target || !Array.isArray(target.messages) || !Array.isArray(rec.messages)) return null
        const targetMsgs = target.messages as unknown[]
        for (const msg of rec.messages) {
          targetMsgs.push(msg)
        }
      } else {
        return null
      }
    }
  }
  const stores: Record<string, readonly Record<string, unknown>[]> = Object.create(null)
  for (const [name, list] of storesMap) {
    stores[name] = list
  }
  return {
    format: 'jingluo.legacy-sealed-checkpoint.v1',
    attempt: manifest.attempt,
    source: manifest.source,
    version: manifest.version,
    storeNames: manifest.storeNames,
    settings: manifest.settings,
    stores,
    originals: manifest.originals,
  }
}

async function tryLoadValidCheckpoint(
  files: FilePort,
  source: Parameters<typeof prepareSealedLegacyUnits>[0]['source'],
  checksum: { sha256(bytes: Uint8Array): Promise<string> },
) {
  try {
    if (typeof files.exists === 'function' && !(await files.exists(LEGACY_SEALED_CHECKPOINT_PATH))) {
      return null
    }
    const rawBytes = await files.readBytes(LEGACY_SEALED_CHECKPOINT_PATH)
    if (rawBytes.byteLength === 0) return null
    const rawJson = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(rawBytes)) as
      | SealedLegacyCheckpointPayload
      | SealedLegacyCheckpointV2Manifest
    let keepParts: ReadonlySet<string> | undefined
    let payload: SealedLegacyCheckpointPayload | null
    if (rawJson && typeof rawJson === 'object' && rawJson.format === 'jingluo.legacy-sealed-checkpoint.v2') {
      keepParts = new Set(rawJson.parts)
      payload = await rehydrateV2StoresFromParts(files, rawJson)
    } else {
      payload = rawJson as SealedLegacyCheckpointPayload
    }
    if (payload === null) return null
    const resumed = await reconstructSealedLegacyUnitsFromCheckpoint({
      checkpoint: payload,
      expectedSource: source,
      files,
      checksum,
    })
    if (resumed === null) return null
    return { resumed, checkpoint: payload, keepParts }
  } catch {
    return null
  }
}

const shouldUseChunkedCheckpointV2 = (payload: SealedLegacyCheckpointPayload): boolean => {
  if ((payload.estimatedMetadataBytes ?? 0) > CHECKPOINT_STREAM_THRESHOLD_BYTES) {
    return true
  }
  const sessions = payload.stores.sessions
  if (Array.isArray(sessions)) {
    let totalMsgs = 0
    for (const s of sessions) {
      if (Array.isArray(s.messages)) {
        totalMsgs += s.messages.length
        if (totalMsgs > 512) return true
      }
    }
  }
  return false
}

async function persistCheckpointBestEffort(
  files: FilePort,
  payload: SealedLegacyCheckpointPayload,
): Promise<void> {
  const createdParts: string[] = []
  try {
    const encoder = new TextEncoder()
    if (!shouldUseChunkedCheckpointV2(payload)) {
      const { estimatedMetadataBytes: _est, ...cleanV1 } = payload
      const encoded = encoder.encode(JSON.stringify(cleanV1))
      await writeFilePortBytes(files, LEGACY_SEALED_CHECKPOINT_PATH, encoded)
      return
    }

    // V2 分块流式检查点：按 <= 2 MiB NDJSON 分片落盘，永不对 500MB 总库或 100MB 单会话做整包 JSON.stringify。
    await sweepCheckpointV2Parts(files)
    let partIndex = 0
    let bufferedLines: string[] = []
    let bufferedBytes = 0

    const flushPart = async (): Promise<void> => {
      if (bufferedLines.length === 0) return
      const partPath = `${CHECKPOINT_V2_PART_PREFIX}${payload.attempt}-${String(partIndex).padStart(4, '0')}.ndjson`
      partIndex += 1
      const partBytes = encoder.encode(bufferedLines.join(''))
      bufferedLines = []
      bufferedBytes = 0
      const ok = await writeFilePortBytes(files, partPath, partBytes)
      if (!ok) {
        throw new Error('checkpoint writer unavailable')
      }
      createdParts.push(partPath)
    }

    const pushRecordLine = async (rec: CheckpointV2Record): Promise<void> => {
      const line = `${JSON.stringify(rec)}\n`
      const lineBytes = line.length * 3
      if (bufferedLines.length > 0 && bufferedBytes + lineBytes > CHECKPOINT_PART_TARGET_BYTES) {
        await flushPart()
      }
      bufferedLines.push(line)
      bufferedBytes += encoder.encode(line).byteLength
      if (bufferedBytes >= CHECKPOINT_PART_TARGET_BYTES) {
        await flushPart()
      }
    }

    for (const storeName of payload.storeNames) {
      const rows = payload.stores[storeName] ?? []
      if (storeName === 'sessions') {
        for (const row of rows) {
          const id = typeof row.id === 'string' ? row.id : ''
          const msgs = Array.isArray(row.messages) ? row.messages : null
          if (id.length > 0 && msgs !== null && msgs.length > CHECKPOINT_MSG_SLICE_COUNT) {
            await pushRecordLine({
              k: 's',
              id,
              row: { ...row, messages: msgs.slice(0, CHECKPOINT_MSG_SLICE_COUNT) },
            })
            for (let idx = CHECKPOINT_MSG_SLICE_COUNT; idx < msgs.length; idx += CHECKPOINT_MSG_SLICE_COUNT) {
              await pushRecordLine({
                k: 'm',
                id,
                messages: msgs.slice(idx, idx + CHECKPOINT_MSG_SLICE_COUNT),
              })
            }
          } else {
            await pushRecordLine({ k: 'r', store: storeName, row })
          }
        }
      } else {
        for (const row of rows) {
          await pushRecordLine({ k: 'r', store: storeName, row })
        }
      }
    }
    await flushPart()

    const manifest: SealedLegacyCheckpointV2Manifest = {
      format: 'jingluo.legacy-sealed-checkpoint.v2',
      attempt: payload.attempt,
      source: payload.source,
      version: payload.version,
      storeNames: payload.storeNames,
      settings: payload.settings,
      parts: createdParts,
      originals: payload.originals,
    }
    await writeFilePortBytes(files, LEGACY_SEALED_CHECKPOINT_PATH, encoder.encode(JSON.stringify(manifest)))
  } catch {
    for (const part of createdParts) {
      await files.remove(part).catch(() => undefined)
    }
    // Checkpoint persistence is a resume optimization and must never fail an active migration.
  }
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
  const checksum = { sha256: async (bytes: Uint8Array) => sha256Hex(bytes) }

  const wipeStagingFiles = async () => {
    try {
      if (typeof files.exists === 'function' ? await files.exists(LEGACY_SEALED_CHECKPOINT_PATH) : true) {
        const raw = await files.readBytes(LEGACY_SEALED_CHECKPOINT_PATH).catch(() => new Uint8Array(0))
        if (raw.byteLength > 0) {
          const parsed = JSON.parse(new TextDecoder().decode(raw)) as Partial<SealedLegacyCheckpointV2Manifest>
          if (Array.isArray(parsed.parts)) {
            for (const partPath of parsed.parts) {
              if (typeof partPath === 'string') {
                await files.remove(partPath).catch(() => undefined)
              }
            }
          }
        }
      }
    } catch {
      /* ignore corrupt manifest during wipe */
    }
    await files.remove(LEGACY_SEALED_CHECKPOINT_PATH).catch(() => undefined)
    await sweepCheckpointV2Parts(files).catch(() => undefined)
    await sweepInterruptedLegacyOriginals(files, { readMeta: async () => undefined }).catch(() => undefined)
  }

  const wipeAllStagingArtifacts = async () => {
    await wipeStagingFiles()
    await removeTempDb(LEGACY_STAGED_STARTUP_TEMP_DB).catch(() => undefined)
  }

  // Resume shortcut: if a verified sealed extraction checkpoint from an interrupted run is already on disk,
  // reuse it directly without re-launching the hidden WebView or re-streaming hundreds of MiBs.
  const existingCheckpoint = await tryLoadValidCheckpoint(files, source, checksum)
  if (existingCheckpoint !== null) {
    const { resumed, checkpoint, keepParts } = existingCheckpoint
    await sweepCheckpointV2Parts(files, keepParts).catch(() => undefined)
    const manifestJson = JSON.stringify({ attempt: checkpoint.attempt, originals: checkpoint.originals })
    await sweepInterruptedLegacyOriginals(files, {
      readMeta: async (k) => (k === LEGACY_ORIGINAL_MANIFEST_KEY ? manifestJson : undefined),
    }).catch(() => undefined)
    if (resumed.sealedOriginalBytes > 0) {
      try {
        report?.({
          phase: 'transfer',
          processedBytes: resumed.sealedOriginalBytes,
          totalBytes: resumed.sealedOriginalBytes,
        })
      } catch {
        /* observational */
      }
    }
    onPhase?.('close-staging')
    return {
      ...resumed,
      checksum,
      resumedFromCheckpoint: true,
      clean: wipeAllStagingArtifacts,
    }
  }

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
  try {
    await configureBoundedTempStaging(driver)
    onPhase?.('clean-staging')
    // 临时库已于第 390 行开库前清理过残骸，此处仅清理 checkpoint 与原件文件，严禁在 driver 仍打开时删除正在使用的数据库文件。
    await wipeStagingFiles()
    onPhase?.('initialize-staging')
    const staging = await bridge.createSqliteStaging(driver)
    await resetDisposableStagingTables(driver)
    onPhase?.('consume-source')
    const hash = createSha256Stream()
    const encoder = new TextEncoder()
    const attempt = formatAttemptUuid(sha256Hex(encoder.encode(`${Date.now()}:${Math.random()}`)))
    const prepared = await prepareSealedLegacyUnits({ native: effectiveNative, source, files, attempt,
      staging,
      limits: { maxRowBytes: STARTUP_MAX_SINGLE_ROW_BYTES },
      digest: { update: (frame) => hash.update(encoder.encode(frame)), finish: () => hash.digest() },
      ...(report === undefined ? {} : { progress: report }),
    }, checksum)
    await persistCheckpointBestEffort(files, prepared.checkpointPayload)
    onPhase?.('close-staging')
    const { checkpointPayload: _omitted, ...publicPrepared } = prepared
    return {
      ...publicPrepared,
      checksum,
      resumedFromCheckpoint: false,
      clean: wipeAllStagingArtifacts,
    }
  } catch (error) {
    // 先清理文件，再由 finally 中的 closeAndDeleteTempDb() 按「先 close 后 delete」顺序安全删库。
    await wipeStagingFiles()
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
