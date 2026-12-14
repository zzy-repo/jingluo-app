import { createSha256Stream } from '@jingluo/infrastructure/crypto/sha256'
import type { FilePort } from '@jingluo/contracts/files'
import type { bridge } from '@jingluo/infrastructure/migration'
import { readAndConsumeStagedLegacy } from './legacyIdbNativeStage.js'
import { createLegacyUnitWireStage, type LegacyUnitKind } from './legacyIdbUnitDecoder.js'

import { LegacyStageError, legacyStageStep } from './legacyStageError.js'

const DEFAULT_MAX_ROW_BYTES = 16 * 1024 * 1024
const DEFAULT_MAX_OTHER_JSON_BYTES = 8 * 1024 * 1024
const DEFAULT_MAX_DECODED_BYTES = 1536 * 1024 * 1024
const META_FLUSH_BATCH_SIZE = 64
const META_FLUSH_MAX_CHARS = 1024 * 1024
export const LEGACY_ORIGINAL_MANIFEST_KEY = 'legacy_originals_sealed_v1'
export type LegacySealedOriginal = Readonly<{
  store: string; key: string; field: string; mime: string; logicalPath: string; byteLength: number; sha256: string
}>

export type LegacyOriginalStageLimits = Readonly<{
  maxRowBytes?: number
  maxOtherJsonBytes?: number
  maxDecodedBytes?: number
}>

/** Opt-in transport staging. The supplied SQLite staging and attempt directory must be private and disposable.
 * The manifest witnesses a verified wire transfer, not semantic reconciliation or library publication.
 */
export async function stageLegacyOriginalPaths(input: {
  native: Parameters<typeof readAndConsumeStagedLegacy>[0]
  source: Parameters<typeof readAndConsumeStagedLegacy>[1]
  digest: Parameters<typeof createLegacyUnitWireStage>[1]
  files: FilePort
  staging: Pick<bridge.StagingPort, 'transaction'>
  attempt: string
  limits?: LegacyOriginalStageLimits
  progress?: Parameters<typeof readAndConsumeStagedLegacy>[4]
  signal?: AbortSignal
}): Promise<readonly LegacySealedOriginal[]> {
  const { files, attempt, signal } = input
  const maxRowBytes = input.limits?.maxRowBytes ?? DEFAULT_MAX_ROW_BYTES
  const maxOtherJsonBytes = input.limits?.maxOtherJsonBytes ?? DEFAULT_MAX_OTHER_JSON_BYTES
  const maxDecodedBytes = input.limits?.maxDecodedBytes ?? DEFAULT_MAX_DECODED_BYTES
  if (!/^[a-f0-9-]{36}$/u.test(attempt) || !files.openNewWriter || !files.hashFile) {
    throw new Error('Legacy file staging capabilities unavailable')
  }
  const originals: LegacySealedOriginal[] = []
  const identities = new Set<string>()
  const ownedPaths: string[] = []
  let writer: Awaited<ReturnType<NonNullable<FilePort['openNewWriter']>>> | undefined
  let binaryHash = createSha256Stream()
  let descriptor: Omit<LegacySealedOriginal, 'logicalPath' | 'sha256'> | undefined
  let kind: LegacyUnitKind | undefined
  let parts: Uint8Array[] = []
  let size = 0
  let ordinal = 0
  try {
    await legacyStageStep('transport-commit', () => input.staging.transaction(async (tx) => {
      let pendingMeta: [string, string][] = []
      let pendingMetaChars = 0
      const flushPendingMeta = async () => {
        if (pendingMeta.length === 0) return
        const batch = pendingMeta
        pendingMeta = []
        pendingMetaChars = 0
        if (tx.putMetaBatch !== undefined) {
          await tx.putMetaBatch(batch)
        } else {
          for (const [k, v] of batch) {
            await tx.putMeta(k, v)
          }
        }
      }
      const stage = createLegacyUnitWireStage({
        async begin(next) {
          signal?.throwIfAborted()
          kind = next
          size = 0
          parts = []
          ordinal += 1
          if (next === 'blob') {
            if (!descriptor) throw new Error('Missing legacy binary descriptor')
            const path = `legacy-import/${attempt}/${ordinal}.blob`
            binaryHash = createSha256Stream()
            writer = await legacyStageStep('original-open', () => files.openNewWriter!(path))
            ownedPaths.push(path)
          }
        },
        async write(bytes) {
          size += bytes.byteLength
          if (kind === 'blob') {
            if (!writer || !descriptor || size > descriptor.byteLength) throw new Error('Invalid legacy binary length')
            if (bytes.byteLength) {
              binaryHash.update(bytes)
              await legacyStageStep('original-write', () => writer!.write(bytes))
            }
          } else {
            const limit = kind === 'row' ? maxRowBytes : maxOtherJsonBytes
            if (size > limit) throw new LegacyStageError(kind === 'row' ? 'row-budget' : 'unit-decode', new Error('Decoded record exceeds its per-unit staging budget'))
            parts.push(bytes)
          }
        },
        async finish() {
          if (kind === 'blob') {
            if (!writer || !descriptor || size !== descriptor.byteLength) throw new Error('Legacy binary length mismatch')
            const logicalPath = ownedPaths[ownedPaths.length - 1]!
            const actual = await legacyStageStep('original-verify', async () => {
              await writer!.close()
              writer = undefined
              const result = await files.hashFile!(logicalPath)
              if (result.byteLength !== size || result.sha256 !== binaryHash.digest()) throw new Error('Invalid staged binary')
              return result
            })
            originals.push({ ...descriptor, logicalPath, sha256: actual.sha256 })
            descriptor = undefined
          } else {
            const bytes = new Uint8Array(size)
            let offset = 0
            for (const part of parts) { bytes.set(part, offset); offset += part.byteLength }
            const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes)
            const value = JSON.parse(text)
            if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid legacy unit')
            if (kind === 'database' && value.dbName !== input.source.dbName) throw new Error('Unexpected legacy database')
            if (kind === 'blob-meta') {
              const { name: store, key, field, bytes: byteLength } = value
              if (![store, key, field].every((item) => typeof item === 'string' && item.length > 0) ||
                  !Number.isSafeInteger(byteLength) || byteLength < 0) throw new Error('Invalid legacy binary descriptor')
              const identity = JSON.stringify([store, key, field])
              if (identities.has(identity)) throw new Error('Duplicate legacy binary descriptor')
              identities.add(identity)
              descriptor = { store, key, field, byteLength, mime: typeof value.mime === 'string' ? value.mime : '' }
            }
            const metaKey = `legacy-unit/${attempt}/${ordinal}`
            const metaVal = JSON.stringify({ kind, value })
            if (pendingMeta.length > 0 && (pendingMeta.length >= META_FLUSH_BATCH_SIZE || pendingMetaChars + metaVal.length > META_FLUSH_MAX_CHARS)) {
              await flushPendingMeta()
            }
            pendingMeta.push([metaKey, metaVal])
            pendingMetaChars += metaVal.length
            if (pendingMeta.length >= META_FLUSH_BATCH_SIZE || pendingMetaChars >= META_FLUSH_MAX_CHARS) {
              await flushPendingMeta()
            }
          }
          parts = []
        },
        async discard() { parts = []; pendingMeta = []; pendingMetaChars = 0; await writer?.discard(); writer = undefined },
      }, input.digest, { maxFrameBytes: 512 * 1024, maxPartBytes: 360 * 1024, maxDecodedBytes }, signal)
      await readAndConsumeStagedLegacy(input.native, input.source, stage, signal, input.progress)
      signal?.throwIfAborted()
      await flushPendingMeta()
      await tx.putMeta(LEGACY_ORIGINAL_MANIFEST_KEY, JSON.stringify({ attempt, units: ordinal, originals }))
    }))
  } catch (error) {
    await writer?.discard().catch(() => undefined)
    for (const path of ownedPaths) await files.remove(path).catch(() => undefined)
    throw error
  }
  return originals
}
