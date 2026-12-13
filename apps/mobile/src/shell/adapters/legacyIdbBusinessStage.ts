import { bridge } from '@jingluo/infrastructure/migration'
import { LEGACY_ORIGINAL_MANIFEST_KEY, stageLegacyOriginalPaths } from './legacyIdbOriginalStage.js'
import { legacyStageStep } from './legacyStageError.js'
import { reconcileAndPublishLegacyOriginals } from './legacyIdbOriginalPublish.js'

const MAX_METADATA_BYTES = 32 * 1024 * 1024
const MAX_ASSET_BYTES = 8 * 1024 * 1024

type StatCapableFiles = { stat(path: string): Promise<{ byteLength: number } | null> }
const hasDurableStat = (files: unknown): files is StatCapableFiles =>
  typeof files === 'object' && files !== null && typeof (files as Partial<StatCapableFiles>).stat === 'function'

/** Explicit compatibility lane only; use fresh, isolated business staging per attempt. */
export async function prepareSealedLegacyUnits(transport: Parameters<typeof stageLegacyOriginalPaths>[0] & { staging: bridge.StagingPort },
  checksum: bridge.TargetApplyDeps['checksum'],
) {
  const originals = await stageLegacyOriginalPaths(transport)
  return legacyStageStep('business-metadata', () => projectSealedLegacyUnits(transport, checksum, originals))
}

async function projectSealedLegacyUnits(
  transport: Parameters<typeof prepareSealedLegacyUnits>[0], checksum: bridge.TargetApplyDeps['checksum'],
  originals: Awaited<ReturnType<typeof stageLegacyOriginalPaths>>,
) {
  const { staging, attempt, signal, files } = transport
  const seal = JSON.parse((await staging.readMeta(LEGACY_ORIGINAL_MANIFEST_KEY)) ?? 'null')
  if (!seal || seal.attempt !== attempt || !Number.isSafeInteger(seal.units) || seal.units < 1 || seal.units > 4096) {
    throw new Error('Invalid legacy transport seal')
  }
  const binaryOrdinals = new Set(originals.map((entry) => Number(entry.logicalPath.split('/').at(-1)?.split('.')[0])))
  const settings: Record<string, string> = Object.create(null)
  const rows = new Map<string, Map<string, Record<string, unknown>>>()
  let declared: Set<string> | undefined
  let version = 0
  let activeStore = ''
  let budget = MAX_METADATA_BYTES
  const encoder = new TextEncoder()
  const unitPrefix = `legacy-unit/${attempt}/`
  const prefetchedUnits = staging.readMetaPrefix !== undefined ? await staging.readMetaPrefix(unitPrefix) : undefined
  for (let ordinal = 1; ordinal <= seal.units; ordinal += 1) {
    signal?.throwIfAborted()
    if (binaryOrdinals.has(ordinal)) continue
    const metaKey = `${unitPrefix}${ordinal}`
    const unit = prefetchedUnits !== undefined ? prefetchedUnits.get(metaKey) : await staging.readMeta(metaKey)
    if (!unit || (budget -= encoder.encode(unit).byteLength) < 0) throw new Error('Missing or oversized legacy metadata')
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
      const row = value.row
      const items = rows.get(activeStore)
      if (!row || typeof row !== 'object' || Array.isArray(row) || value.name !== activeStore || !items) throw new Error('Unexpected legacy row')
      const id = row[bridge.legacyPrimaryKeyOf(activeStore)]
      if (typeof id !== 'string' || !id || items.has(id)) throw new Error('Invalid or duplicate legacy row id')
      items.set(id, row)
    } else if (kind !== 'blob-meta') throw new Error('Unexpected legacy unit')
  }
  if (!declared || rows.size !== declared.size) throw new Error('Incomplete legacy stores')
  const attachmentPaths = new Map<string, string>()
  const verifiedInitialDigests = new Map<string, { readonly byteLength: number; readonly sha256: string }>()
  const hashFile = files.hashFile?.bind(files)
  if (!hashFile) throw new Error('Missing legacy file hashing')
  for (const entry of originals) await legacyStageStep('business-binary', async () => {
    const row = rows.get(entry.store)?.get(entry.key)
    if (!row || Object.hasOwn(row, entry.field)) throw new Error('Unmapped legacy binary')
    if (entry.store === 'files' && entry.field === 'blob') {
      attachmentPaths.set(entry.key, entry.logicalPath)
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
    readAll: async (store) => [...(rows.get(store)?.values() ?? [])],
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
  for (const id of attachmentPaths.keys()) if (!rows.get('files')?.has(id)) throw new Error('Missing sealed file row')
  return { source, settings: { readAll: async () => settings }, logicalPathOf: async (id: string) => attachmentPaths.get(id),
    version, recordCount: rows.get('sessions')?.size ?? 0,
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
