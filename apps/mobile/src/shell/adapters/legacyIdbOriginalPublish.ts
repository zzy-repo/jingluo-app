import type { FilePort } from '@jingluo/contracts/files'
import { bridge } from '@jingluo/infrastructure/migration'
import { LEGACY_ORIGINAL_MANIFEST_KEY, type LegacySealedOriginal } from './legacyIdbOriginalStage.js'

const attemptPattern = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u
const ownedPath = /^legacy-import\/([a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})\/[1-9][0-9]*\.blob$/u

async function readManifest(staging: Pick<bridge.StagingPort, 'readMeta'>): Promise<{
  attempt: string; originals: readonly LegacySealedOriginal[]
} | undefined> {
  const raw = await staging.readMeta(LEGACY_ORIGINAL_MANIFEST_KEY)
  if (raw === undefined) return undefined
  const value = JSON.parse(raw)
  if (!value || typeof value.attempt !== 'string' || !attemptPattern.test(value.attempt) || !Array.isArray(value.originals)) {
    throw new Error('Invalid sealed legacy original manifest')
  }
  const paths = new Set<string>()
  const ids = new Set<string>()
  for (const item of value.originals) {
    if (!item || typeof item.logicalPath !== 'string' || ownedPath.exec(item.logicalPath)?.[1] !== value.attempt ||
        ![item.store, item.key, item.field].every((field) => typeof field === 'string' && field.length > 0) ||
        !Number.isSafeInteger(item.byteLength) || item.byteLength < 0 || typeof item.sha256 !== 'string' ||
        !/^[a-f0-9]{64}$/u.test(item.sha256)) throw new Error('Invalid sealed legacy original entry')
    const id = JSON.stringify([item.store, item.key, item.field])
    if (paths.has(item.logicalPath) || ids.has(id)) throw new Error('Duplicate sealed legacy original entry')
    paths.add(item.logicalPath)
    ids.add(id)
  }
  return value
}

/** Run only under exclusive migration ownership, before opening any new attempt. */
export async function sweepInterruptedLegacyOriginals(
  files: Pick<FilePort, 'list' | 'remove'>, staging: Pick<bridge.StagingPort, 'readMeta'>,
): Promise<void> {
  const manifest = await readManifest(staging)
  const keep = new Set(manifest?.originals.map((entry) => entry.logicalPath))
  for (const path of await files.list('legacy-import')) {
    if (ownedPath.test(path) && !keep.has(path)) await files.remove(path)
  }
}

/** Opt-in for an already populated business stage. Does not write a startup migration witness. */
export async function reconcileAndPublishLegacyOriginals(input: {
  readonly target: Omit<bridge.TargetApplyDeps, 'stagedObjects'>
  readonly snapshot: Parameters<typeof bridge.reconcileStaged>[1]
  readonly manifestStage: Pick<bridge.StagingPort, 'readMeta'>
  readonly merge?: Pick<bridge.MergedApplyDeps, 'scopeId' | 'probe'>
  readonly files: Pick<FilePort, 'hashFile'>
  readonly content: Omit<NonNullable<bridge.TargetApplyDeps['stagedObjects']>, 'logicalPathOf'>
}): Promise<bridge.TargetApplyResult> {
  const manifest = await readManifest(input.manifestStage)
  const hashFile = input.files.hashFile?.bind(input.files)
  if (!manifest || !hashFile) throw new Error('Sealed legacy originals are unavailable')
  const expected = new Map(input.snapshot.attachments.filter((item) => item.origin === 'original').map((item) => [item.fileId, item]))
  const byId = new Map<string, LegacySealedOriginal>()
  for (const entry of manifest.originals) {
    // Other binary fields require an explicit business mapping; never silently publish or skip them.
    if (entry.store !== 'files' && input.snapshot.binaries?.some((item) => item.store === entry.store &&
        item.key === entry.key && item.field === entry.field && item.sha256 === entry.sha256 && item.bytes === entry.byteLength)) continue
    const expectedEntry = entry.store === 'files' && entry.field === 'blob' ? expected.get(entry.key) : undefined
    if (!expectedEntry || expectedEntry.sha256 !== entry.sha256 || expectedEntry.bytes !== entry.byteLength) {
      throw new Error('Sealed legacy original does not match business snapshot')
    }
    byId.set(entry.key, entry)
  }
  if (byId.size !== expected.size) throw new Error('Sealed legacy original manifest is incomplete')
  const verification = await bridge.reconcileStaged({ ...input.target,
    hashStagedOriginal: async (id) => {
      const entry = byId.get(id)
      return entry ? hashFile(entry.logicalPath) : undefined
    },
  }, input.snapshot)
  if (!verification.ok) throw new Error('Legacy business reconciliation failed before publication')
  const stagedObjects = { ...input.content, logicalPathOf: async (id: string) => byId.get(id)?.logicalPath }
  if (input.merge) {
    const merged = await bridge.applyMergedStagedToTarget({ ...input.target, ...input.merge, stagedObjects })
    return merged.applied
  }
  return bridge.applyStagedToTarget({ ...input.target, stagedObjects })
}
