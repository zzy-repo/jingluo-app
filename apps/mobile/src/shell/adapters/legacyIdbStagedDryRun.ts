import type { bridge } from '@jingluo/infrastructure/migration'
import { readAndConsumeStagedLegacy } from './legacyIdbNativeStage.js'
import { createLegacyUnitWireStage, type LegacyUnitKind } from './legacyIdbUnitDecoder.js'

const MAX_BYTES = 1536 * 1024 * 1024
const MAX_JSON_BYTES = 64 * 1024 * 1024
const MAX_UNITS = 262_144
const asRecord = (value: unknown): Record<string, unknown> => {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new Error('Invalid legacy unit record')
  return value as Record<string, unknown>
}

/** Opt-in dry run only. Supply disposable staging, never the active library. No commit/publish. */
export async function dryRunLegacyStagedConsumer(input: {
  native: Parameters<typeof readAndConsumeStagedLegacy>[0]
  source: Parameters<typeof readAndConsumeStagedLegacy>[1]
  digest: Parameters<typeof createLegacyUnitWireStage>[1]
  staging: Pick<bridge.StagingPort, 'transaction'>
  signal?: AbortSignal
  progress?: Parameters<typeof readAndConsumeStagedLegacy>[4]
}): Promise<Readonly<{ units: number; bytes: number; rows: number; settings: number; blobs: number }>> {
  const rollback = new Error('legacy staged dry-run rollback')
  const stats = { units: 0, bytes: 0, rows: 0, settings: 0, blobs: 0 }
  try {
    await input.staging.transaction(async (tx) => {
      let kind: LegacyUnitKind | undefined
      let parts: Uint8Array[] = []
      let bytes = 0
      let chunk = 0
      let expectedBlobBytes: number | undefined
      let declaredStores: Set<string> | undefined
      const stores = new Set<string>()
      const seenSessionIds = new Set<string>()
      let activeStore: string | undefined
      const wire = createLegacyUnitWireStage({
        async begin(nextKind) {
          input.signal?.throwIfAborted()
          if (kind !== undefined || ++stats.units > MAX_UNITS) throw new Error('Too many legacy dry-run units')
          kind = nextKind
          bytes = 0
          chunk = 0
          parts = []
        },
        async write(data) {
          if (kind === undefined) throw new Error('Missing legacy unit')
          bytes += data.byteLength
          stats.bytes += data.byteLength
          if (stats.bytes > MAX_BYTES) throw new Error('Legacy dry-run byte limit')
          if (kind === 'blob') {
            if (expectedBlobBytes === undefined || bytes > expectedBlobBytes) throw new Error('Invalid legacy binary length')
            if (data.byteLength > 0) await tx.putOriginal(`dry-run/${stats.units}/${chunk++}`, data)
          } else {
            if (bytes > MAX_JSON_BYTES) throw new Error('Legacy dry-run JSON unit limit')
            parts.push(data)
          }
        },
        async finish() {
          if (kind === 'blob') {
            if (bytes !== expectedBlobBytes) throw new Error('Legacy binary length mismatch')
            expectedBlobBytes = undefined
            stats.blobs += 1
          } else {
            const merged = new Uint8Array(bytes)
            let offset = 0
            for (const part of parts) { merged.set(part, offset); offset += part.byteLength }
            const text = new TextDecoder('utf-8', { fatal: true }).decode(merged)
            const value = asRecord(JSON.parse(text))
            if (kind === 'database') {
              const names = value.storeNames
              if (declaredStores || value.dbName !== input.source.dbName || typeof value.version !== 'number' ||
                  !Number.isSafeInteger(value.version) || value.version < 1 || !Array.isArray(names) ||
                  names.some((name) => typeof name !== 'string' || !name) || new Set(names).size !== names.length) {
                throw new Error('Invalid legacy database descriptor')
              }
              declaredStores = new Set(names)
            } else if (kind === 'store') {
              if (typeof value.name !== 'string' || !declaredStores?.has(value.name) || stores.has(value.name)) {
                throw new Error('Invalid legacy store descriptor')
              }
              stores.add(value.name)
              activeStore = value.name
            } else if (kind === 'row') {
              if (activeStore === undefined || value.name !== activeStore) throw new Error('Legacy row outside its store')
              if (typeof value.appendMessagesTo === 'string') {
                if (activeStore !== 'sessions' || !seenSessionIds.has(value.appendMessagesTo) || !Array.isArray(value.messages)) {
                  throw new Error('Invalid legacy session message continuation')
                }
              } else {
                const rowRec = asRecord(value.row)
                if (activeStore === 'sessions' && typeof rowRec.id === 'string' && rowRec.id.length > 0) {
                  seenSessionIds.add(rowRec.id)
                }
                stats.rows += 1
              }
            } else if (kind === 'setting') {
              if (typeof value.key !== 'string' || typeof value.value !== 'string') throw new Error('Invalid legacy setting')
              stats.settings += 1
            } else if (kind === 'blob-meta') {
              if (activeStore === undefined || value.name !== activeStore || typeof value.field !== 'string' ||
                  typeof value.key !== 'string' || typeof value.bytes !== 'number' ||
                  !Number.isSafeInteger(value.bytes) || value.bytes < 0 || expectedBlobBytes !== undefined) {
                throw new Error('Invalid legacy binary descriptor')
              }
              expectedBlobBytes = value.bytes
            } else {
              throw new Error('Missing legacy unit kind')
            }
            await tx.putMeta(`dry-run/${stats.units}/${kind}`, text)
          }
          kind = undefined
          parts = []
        },
        async discard() { kind = undefined; parts = [] },
      }, input.digest, { maxFrameBytes: 512 * 1024, maxPartBytes: 360 * 1024, maxDecodedBytes: MAX_BYTES }, input.signal)
      await readAndConsumeStagedLegacy(input.native, input.source, wire, input.signal, input.progress)
      input.signal?.throwIfAborted()
      if (!declaredStores || stores.size !== declaredStores.size || expectedBlobBytes !== undefined || kind !== undefined) {
        throw new Error('Incomplete legacy database dry run')
      }
      throw rollback
    })
  } catch (error) {
    if (error === rollback) return stats
    throw error
  }
  throw new Error('Legacy dry-run staging failed to roll back')
}
