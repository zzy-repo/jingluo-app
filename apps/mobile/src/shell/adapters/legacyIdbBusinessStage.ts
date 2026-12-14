import type { FilePort } from '@jingluo/contracts/files'
import { bridge } from '@jingluo/infrastructure/migration'
import { LEGACY_ORIGINAL_MANIFEST_KEY, stageLegacyOriginalPaths, type LegacySealedOriginal } from './legacyIdbOriginalStage.js'
import { legacyStageStep } from './legacyStageError.js'
import { reconcileAndPublishLegacyOriginals } from './legacyIdbOriginalPublish.js'

const MAX_METADATA_BYTES = 1536 * 1024 * 1024
const MAX_SEALED_UNITS = 262_144
const MAX_ASSET_BYTES = 8 * 1024 * 1024
const UNIT_READ_WINDOW = 32
const PROJECT_YIELD_BYTES = 8 * 1024 * 1024

const yieldProjectionTurn = (): Promise<void> =>
  new Promise((resolve) => {
    setTimeout(resolve, 0)
  })

type StatCapableFiles = { stat(path: string): Promise<{ byteLength: number } | null> }
const hasDurableStat = (files: unknown): files is StatCapableFiles =>
  typeof files === 'object' && files !== null && typeof (files as Partial<StatCapableFiles>).stat === 'function'

export type SealedLegacyCheckpointPayload = {
  readonly format: 'jingluo.legacy-sealed-checkpoint.v1'
  readonly attempt: string
  readonly source: {
    readonly dbName: string
    readonly origin: string
    readonly locationId: string
  }
  readonly version: number
  readonly storeNames: readonly string[]
  readonly settings: Readonly<Record<string, string>>
  readonly stores: Readonly<Record<string, readonly Record<string, unknown>[]>>
  readonly originals: readonly LegacySealedOriginal[]
  readonly estimatedMetadataBytes?: number
}

/** Explicit compatibility lane only; use fresh, isolated business staging per attempt. */
export async function prepareSealedLegacyUnits(transport: Parameters<typeof stageLegacyOriginalPaths>[0] & { staging: bridge.StagingPort },
  checksum: bridge.TargetApplyDeps['checksum'],
) {
  const originals = await stageLegacyOriginalPaths(transport)
  return legacyStageStep('business-metadata', () => projectSealedLegacyUnits(transport, checksum, originals))
}

async function hydrateSealedLegacyMemorySource(input: {
  readonly version: number
  readonly declared: readonly string[]
  readonly settings: Readonly<Record<string, string>>
  readonly storeMap: Map<string, Map<string, Record<string, unknown>>>
  readonly originals: readonly LegacySealedOriginal[]
  readonly files: FilePort
  readonly checksum: bridge.TargetApplyDeps['checksum']
  readonly signal?: AbortSignal
  readonly initialMetadataBudget: number
}) {
  const { version, declared, settings, storeMap, originals, files, checksum, signal } = input
  let budget = input.initialMetadataBudget
  const attachmentPaths = new Map<string, string>()
  const verifiedInitialDigests = new Map<string, { readonly byteLength: number; readonly sha256: string }>()
  let sealedOriginalBytes = 0
  const hashFile = files.hashFile?.bind(files)
  if (!hashFile) throw new Error('Missing legacy file hashing')
  for (const entry of originals) await legacyStageStep('business-binary', async () => {
    const row = storeMap.get(entry.store)?.get(entry.key)
    if (!row || Object.hasOwn(row, entry.field)) throw new Error('Unmapped legacy binary')
    if (entry.store === 'files' && entry.field === 'blob') {
      attachmentPaths.set(entry.key, entry.logicalPath)
      sealedOriginalBytes += entry.byteLength
      // `stageLegacyOriginalPaths` 刚在落盘关闭后执行过一次真实的 `files.hashFile(logicalPath)` 核验；
      // 紧随其后的首轮快照导出可在核实文件仍在且字节长度一致后直接消费一次该实测摘要（对账阶段仍走真磁盘重读）。
      verifiedInitialDigests.set(entry.key, { byteLength: entry.byteLength, sha256: entry.sha256 })
    } else {
      // Existing app_assets schema stores a BLOB. Refuse an unsupported kind or size rather than dropping it.
      const isAsset = entry.store === 'appAssets' && entry.field === 'blob'
      const isVector = entry.store === 'sessionMemory' && entry.field === 'vector'
      if ((!isAsset && !isVector) || entry.byteLength > MAX_ASSET_BYTES ||
          (budget -= entry.byteLength) < 0) throw new Error('Unsupported legacy asset in compatibility lane')
      const bytes = await files.readBytes(entry.logicalPath)
      if (bytes.byteLength !== entry.byteLength || await checksum.sha256(bytes) !== entry.sha256) throw new Error('Legacy asset checksum mismatch')
      row[entry.field] = isVector ? bytes : await legacyStageStep('business-asset', () => new Blob([Uint8Array.from(bytes)], { type: entry.mime }))
    }
  })
  const source: bridge.LegacySourcePort = {
    version: async () => version,
    storeNames: async () => [...declared],
    readAll: async (store) => [...(storeMap.get(store)?.values() ?? [])],
    readOriginal: async () => { throw new Error('Sealed originals must not be read whole') },
    hashOriginal: async (id) => {
      signal?.throwIfAborted()
      const path = attachmentPaths.get(id)
      if (!path) return undefined
      const initial = verifiedInitialDigests.get(id)
      if (initial !== undefined) {
        verifiedInitialDigests.delete(id)
        if (hasDurableStat(files)) {
          const stat = await files.stat(path)
          if (stat !== null && stat.byteLength === initial.byteLength) {
            return initial
          }
        } else if (typeof files.exists === 'function') {
          if (await files.exists(path)) {
            return initial
          }
        }
      }
      return hashFile(path)
    },
    close: async () => undefined,
  }
  for (const id of attachmentPaths.keys()) if (!storeMap.get('files')?.has(id)) throw new Error('Missing sealed file row')
  return {
    source,
    settings: { readAll: async () => ({ ...settings }) },
    logicalPathOf: async (id: string) => attachmentPaths.get(id),
    releaseMemoryStores: () => {
      storeMap.clear()
      verifiedInitialDigests.clear()
    },
    version,
    recordCount: storeMap.get('sessions')?.size ?? 0,
    sealedOriginalBytes,
  }
}

export async function reconstructSealedLegacyUnitsFromCheckpoint(input: {
  readonly checkpoint: SealedLegacyCheckpointPayload
  readonly expectedSource: { readonly dbName: string; readonly origin: string; readonly locationId: string }
  readonly files: FilePort
  readonly checksum: bridge.TargetApplyDeps['checksum']
  readonly signal?: AbortSignal
}) {
  const { checkpoint, expectedSource, files, checksum, signal } = input
  if (
    checkpoint.format !== 'jingluo.legacy-sealed-checkpoint.v1' ||
    checkpoint.source.dbName !== expectedSource.dbName ||
    checkpoint.source.origin !== expectedSource.origin ||
    checkpoint.source.locationId !== expectedSource.locationId ||
    !Number.isSafeInteger(checkpoint.version) ||
    checkpoint.version <= 0 ||
    !Array.isArray(checkpoint.storeNames) ||
    checkpoint.storeNames.length === 0
  ) {
    return null
  }
  // Verify every sealed blob file is still intact on disk before accepting the checkpoint.
  for (const entry of checkpoint.originals) {
    if (
      typeof entry.logicalPath !== 'string' ||
      !entry.logicalPath.startsWith(`legacy-import/${checkpoint.attempt}/`) ||
      !Number.isSafeInteger(entry.byteLength) ||
      entry.byteLength < 0
    ) {
      return null
    }
    if (hasDurableStat(files)) {
      const stat = await files.stat(entry.logicalPath).catch(() => null)
      if (stat === null || stat.byteLength !== entry.byteLength) return null
    } else if (typeof files.exists === 'function') {
      if (!(await files.exists(entry.logicalPath).catch(() => false))) return null
    } else {
      const hash = await files.hashFile?.(entry.logicalPath).catch(() => null)
      if (!hash || hash.byteLength !== entry.byteLength || hash.sha256 !== entry.sha256) return null
    }
  }
  const storeMap = new Map<string, Map<string, Record<string, unknown>>>()
  for (const storeName of checkpoint.storeNames) {
    const rawRows = checkpoint.stores[storeName]
    if (!Array.isArray(rawRows)) return null
    const pk = bridge.legacyPrimaryKeyOf(storeName)
    const items = new Map<string, Record<string, unknown>>()
    for (const rawRow of rawRows) {
      if (!rawRow || typeof rawRow !== 'object' || Array.isArray(rawRow)) return null
      const id = rawRow[pk]
      if (typeof id !== 'string' || id.length === 0 || items.has(id)) return null
      items.set(id, storeName === 'appAssets' || storeName === 'sessionMemory' ? { ...rawRow } : rawRow)
    }
    storeMap.set(storeName, items)
  }
  return hydrateSealedLegacyMemorySource({
    version: checkpoint.version,
    declared: checkpoint.storeNames,
    settings: checkpoint.settings,
    storeMap,
    originals: checkpoint.originals,
    files,
    checksum,
    signal,
    initialMetadataBudget: MAX_METADATA_BYTES,
  })
}

async function projectSealedLegacyUnits(
  transport: Parameters<typeof prepareSealedLegacyUnits>[0], checksum: bridge.TargetApplyDeps['checksum'],
  originals: Awaited<ReturnType<typeof stageLegacyOriginalPaths>>,
) {
  const { staging, attempt, signal, files } = transport
  const seal = JSON.parse((await staging.readMeta(LEGACY_ORIGINAL_MANIFEST_KEY)) ?? 'null')
  if (!seal || seal.attempt !== attempt || !Number.isSafeInteger(seal.units) || seal.units < 1 || seal.units > MAX_SEALED_UNITS) {
    throw new Error('Invalid legacy transport seal')
  }
  const binaryOrdinals = new Set(originals.map((entry) => Number(entry.logicalPath.split('/').at(-1)?.split('.')[0])))
  const settings: Record<string, string> = Object.create(null)
  const rows = new Map<string, Map<string, Record<string, unknown>>>()
  let declared: Set<string> | undefined
  let version = 0
  let activeStore = ''
  let budget = MAX_METADATA_BYTES
  let consumedMetadataBytes = 0
  let bytesSinceYield = 0
  const encoder = new TextEncoder()
  const unitPrefix = `legacy-unit/${attempt}/`
  const smallPrefetched =
    seal.units <= 64 && staging.readMetaBatch === undefined && staging.readMetaPrefix !== undefined
      ? await staging.readMetaPrefix(unitPrefix)
      : undefined

  let windowStart = 1
  let windowMap: ReadonlyMap<string, string> | undefined
  let windowEnd = 0

  const readUnitAt = async (ordinal: number): Promise<string | undefined> => {
    const metaKey = `${unitPrefix}${ordinal}`
    if (smallPrefetched !== undefined) {
      return smallPrefetched.get(metaKey)
    }
    if (staging.readMetaBatch !== undefined) {
      if (windowMap === undefined || ordinal > windowEnd) {
        windowStart = ordinal
        windowEnd = Math.min(seal.units, windowStart + UNIT_READ_WINDOW - 1)
        const batchKeys: string[] = []
        for (let k = windowStart; k <= windowEnd; k += 1) {
          if (!binaryOrdinals.has(k)) {
            batchKeys.push(`${unitPrefix}${k}`)
          }
        }
        windowMap = batchKeys.length > 0 ? await staging.readMetaBatch(batchKeys) : new Map()
      }
      return windowMap.get(metaKey)
    }
    return staging.readMeta(metaKey)
  }

  for (let ordinal = 1; ordinal <= seal.units; ordinal += 1) {
    signal?.throwIfAborted()
    if (binaryOrdinals.has(ordinal)) continue
    const unit = await readUnitAt(ordinal)
    const unitBytes = unit !== undefined ? encoder.encode(unit).byteLength : 0
    if (!unit || (budget -= unitBytes) < 0) throw new Error('Missing or oversized legacy metadata')
    consumedMetadataBytes += unitBytes
    bytesSinceYield += unitBytes
    const { kind, value } = JSON.parse(unit)
    if (kind === 'database') {
      if (ordinal !== 1 || !Number.isSafeInteger(value.version) || !Array.isArray(value.storeNames) ||
          value.storeNames.some((name: unknown) => typeof name !== 'string') || new Set(value.storeNames).size !== value.storeNames.length) {
        throw new Error('Invalid legacy database descriptor')
      }
      version = value.version
      declared = new Set(value.storeNames)
    } else if (kind === 'setting') {
      if (typeof value.key !== 'string' || typeof value.value !== 'string' || Object.hasOwn(settings, value.key)) throw new Error('Invalid legacy setting')
      settings[value.key] = value.value
    } else if (kind === 'store') {
      if (!declared?.has(value.name) || rows.has(value.name) || value.keyPath !== bridge.legacyPrimaryKeyOf(value.name)) {
        throw new Error('Invalid legacy store descriptor')
      }
      activeStore = value.name
      rows.set(activeStore, new Map())
    } else if (kind === 'row') {
      const items = rows.get(activeStore)
      if (value.name !== activeStore || !items) throw new Error('Unexpected legacy row')
      if (typeof value.appendMessagesTo === 'string') {
        if (activeStore !== 'sessions' || value.appendMessagesTo.length === 0 || !Array.isArray(value.messages)) {
          throw new Error('Invalid legacy session message continuation')
        }
        const existing = items.get(value.appendMessagesTo)
        if (!existing || !Array.isArray(existing.messages)) {
          throw new Error('Orphan legacy session message continuation')
        }
        const targetMessages = existing.messages as unknown[]
        for (const msg of value.messages) {
          targetMessages.push(msg)
        }
      } else {
        const row = value.row
        if (!row || typeof row !== 'object' || Array.isArray(row)) throw new Error('Unexpected legacy row')
        const id = row[bridge.legacyPrimaryKeyOf(activeStore)]
        if (typeof id !== 'string' || !id || items.has(id)) throw new Error('Invalid or duplicate legacy row id')
        items.set(id, row)
      }
    } else if (kind !== 'blob-meta') throw new Error('Unexpected legacy unit')

    if (bytesSinceYield >= PROJECT_YIELD_BYTES && ordinal < seal.units) {
      bytesSinceYield = 0
      await yieldProjectionTurn()
    }
  }
  windowMap = undefined
  if (!declared || rows.size !== declared.size) throw new Error('Incomplete legacy stores')

  // Capture clean JSON rows (only shallow-cloning stores mutated by binary hydration: appAssets / sessionMemory).
  const storeList = [...declared]
  const checkpointStores: Record<string, readonly Record<string, unknown>[]> = Object.create(null)
  for (const storeName of storeList) {
    const storeValues = [...(rows.get(storeName)?.values() ?? [])]
    checkpointStores[storeName] =
      storeName === 'appAssets' || storeName === 'sessionMemory'
        ? storeValues.map((r) => ({ ...r }))
        : storeValues
  }
  const checkpointPayload: SealedLegacyCheckpointPayload = {
    format: 'jingluo.legacy-sealed-checkpoint.v1',
    attempt,
    source: {
      dbName: transport.source.dbName,
      origin: transport.source.origin,
      locationId: transport.source.locationId,
    },
    version,
    storeNames: storeList,
    settings: { ...settings },
    stores: checkpointStores,
    originals,
    estimatedMetadataBytes: consumedMetadataBytes,
  }

  const hydrated = await hydrateSealedLegacyMemorySource({
    version,
    declared: storeList,
    settings,
    storeMap: rows,
    originals,
    files,
    checksum,
    signal,
    initialMetadataBudget: budget,
  })
  return {
    ...hydrated,
    checkpointPayload,
  }
}

export async function migrateSealedLegacyUnits(input: {
  transport: Parameters<typeof prepareSealedLegacyUnits>[0]
  target: Parameters<typeof reconcileAndPublishLegacyOriginals>[0]['target']
  content: Parameters<typeof reconcileAndPublishLegacyOriginals>[0]['content']
  merge?: NonNullable<Parameters<typeof reconcileAndPublishLegacyOriginals>[0]['merge']>
  disk: Parameters<typeof bridge.stageSnapshot>[0]['disk']
}) {
  const { transport, target, disk } = input
  const prepared = await prepareSealedLegacyUnits(transport, target.checksum)
  const deps = { clock: { now: target.now }, source: prepared.source, checksum: target.checksum }
  const snapshot = await bridge.exportLegacySnapshot({ ...deps, settings: prepared.settings })
  await bridge.stageSnapshot({ ...deps, staging: target.staging, disk }, snapshot)
  transport.signal?.throwIfAborted()
  return reconcileAndPublishLegacyOriginals({ target, snapshot, manifestStage: transport.staging, files: transport.files, content: input.content,
    ...(input.merge ? { merge: input.merge } : {}),
  })
}
