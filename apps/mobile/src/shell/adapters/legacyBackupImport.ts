import * as sha256Mod from '@jingluo/infrastructure/crypto/sha256'
const { sha256Hex } = sha256Mod
const createSha256StreamOpt = typeof sha256Mod.createSha256Stream === 'function' ? sha256Mod.createSha256Stream : undefined
import { readLegacyBackupSet, type LegacyBackupReadOutcome } from './legacyBackupArchive.js'

export type LegacyBackupImportPreview = Readonly<{
  previewId: string
  createdAt: string
  sessions: number
  messages: number
  attachments: number
}>
export type LegacyBackupImportResult = Readonly<{ added: number; merged: number; skipped: number }>

export type LegacyImportPhase =
  | 'reading'
  | 'unpacking'
  | 'verifying-manifest'
  | 'comparing'
  | 'committing'
  | 'prepared'
  | 'done'
  | 'failed'
  | 'cancelled'

export type LegacyImportProgressEvent = Readonly<{
  phase: LegacyImportPhase
  completed: number | null
  total: number | null
  at: number
}>

export type LegacyImportProgressPort = Readonly<{
  subscribe(listener: (event: LegacyImportProgressEvent) => void): () => void
}>

export type LegacyBackupImportCapability = {
  pickPreview(options?: { readonly signal?: AbortSignal }): Promise<LegacyBackupImportPreview | null>
  merge(previewId: string): Promise<LegacyBackupImportResult>
  discard(previewId: string): void
  readonly progress?: LegacyImportProgressPort
}
export type PickedLegacyBackupFile = Readonly<
  | {
      name: string
      bytes: Uint8Array
      sizeBytes?: number
      readRange?: (offset: number, length: number) => Promise<Uint8Array | undefined>
      close?: () => Promise<void>
    }
  | {
      name: string
      bytes?: undefined
      sizeBytes: number
      readRange: (offset: number, length: number) => Promise<Uint8Array | undefined>
      close?: () => Promise<void>
    }
>
export type VerifiedLegacyImport = Extract<LegacyBackupReadOutcome, { state: 'valid' }>
export const LEGACY_MANUAL_MAX_BYTES = 1024 * 1024 * 1024
export const LEGACY_MANUAL_MAX_MANIFEST_BYTES = 4 * 1024 * 1024
const filePattern = /^(b-\d{8}T\d{9}Z)\.(manifest\.json|zip|attachments\.zip)$/
const invalid = () => new Error('请选择同一份支持的旧版鲸落备份的清单、主 ZIP 和清单声明的附件 ZIP。')

export const LEGACY_IMPORT_CANCELLED = 'legacy-import-cancelled'
const cancelled = () => new Error(LEGACY_IMPORT_CANCELLED)
export const wasLegacyImportCancelled = (error: unknown): boolean =>
  error instanceof Error && error.message === LEGACY_IMPORT_CANCELLED

const raceAbort = <T,>(work: Promise<T>, signal: AbortSignal): Promise<T> => {
  if (signal.aborted) return Promise.reject(cancelled())
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => {
      reject(cancelled())
    }
    signal.addEventListener('abort', onAbort, { once: true })
    work.then(
      (value) => {
        signal.removeEventListener('abort', onAbort)
        resolve(value)
      },
      (error: unknown) => {
        signal.removeEventListener('abort', onAbort)
        reject(error)
      },
    )
  })
}

export const verifyPickedLegacyBackup = async (
  selected: readonly PickedLegacyBackupFile[],
  options: { readonly report?: (phase: LegacyImportPhase) => void } = {},
): Promise<VerifiedLegacyImport> => {
  const closeAllSelected = async () => {
    await Promise.all(selected.map((f) => f.close?.().catch(() => undefined)))
  }
  if (selected.length < 2 || selected.length > 3) {
    await closeAllSelected()
    throw invalid()
  }
  const files = new Map<string, PickedLegacyBackupFile>()
  let total = 0
  let setId: string | undefined
  let hasRangeOnlyFile = false
  for (const item of selected) {
    const { name } = item
    const size = item.bytes !== undefined ? item.bytes.byteLength : item.sizeBytes
    if (item.bytes === undefined) {
      hasRangeOnlyFile = true
    }
    const suffix = filePattern.exec(name)
    total += size
    if (suffix === null || files.has(name) || (setId !== undefined && setId !== suffix[1]) ||
        total > LEGACY_MANUAL_MAX_BYTES || (name.endsWith('.manifest.json') && size > LEGACY_MANUAL_MAX_MANIFEST_BYTES)) {
      await closeAllSelected()
      throw invalid()
    }
    setId = suffix[1]
    files.set(name, item)
  }
  options.report?.('unpacking')
  const result = await readLegacyBackupSet({
    dir: {
      list: async () =>
        [...files].map(([name, item]) => ({
          name,
          sizeBytes: item.bytes !== undefined ? item.bytes.byteLength : item.sizeBytes,
          mtimeMs: 0,
        })),
      read: async (name) => {
        const item = files.get(name)
        if (item === undefined) return undefined
        if (item.bytes !== undefined) return item.bytes
        if (item.sizeBytes === 0) return new Uint8Array(0)
        return item.readRange(0, item.sizeBytes)
      },
      readRange: async (name, offset, length) => {
        const item = files.get(name)
        if (item === undefined) return undefined
        if (item.readRange !== undefined) return item.readRange(offset, length)
        if (item.bytes !== undefined) {
          if (offset < 0 || length < 0 || offset + length > item.bytes.byteLength) return undefined
          return item.bytes.subarray(offset, offset + length)
        }
        return undefined
      },
      close: closeAllSelected,
    },
    ...(setId === undefined ? {} : { setId }),
    digest: sha256Hex,
    ...(createSha256StreamOpt === undefined ? {} : { digestStream: createSha256StreamOpt }),
    preferStreamingRangeRead: hasRangeOnlyFile,
    limits: { maxTotalBytes: LEGACY_MANUAL_MAX_BYTES, maxManifestBytes: LEGACY_MANUAL_MAX_MANIFEST_BYTES },
  })
  if (result.state !== 'valid') {
    await closeAllSelected()
    throw new Error(invalid().message, { cause: result.state === 'corrupt' ? result.reason : 'no-backup-set' })
  }
  options.report?.('verifying-manifest')
  if (result.warnings.length !== 0 || result.skips.length !== 0 || result.counts.sessions === 0 ||
      files.size !== (result.summary.attachmentsName === null ? 2 : 3)) {
    await result.source.close()
    await closeAllSelected()
    throw invalid()
  }
  return result
}

export const createLegacyBackupImport = (deps: {
  pick: (options: { readonly signal: AbortSignal }) => Promise<readonly PickedLegacyBackupFile[] | null>
  prepare: (
    backup: VerifiedLegacyImport,
    options: { readonly signal: AbortSignal },
  ) => Promise<() => Promise<LegacyBackupImportResult>>
}): LegacyBackupImportCapability => {
  let current: { id: string; run: () => Promise<LegacyBackupImportResult>; close: () => Promise<void> } | undefined
  let revision = 0
  let busy = false
  const listeners = new Set<(event: LegacyImportProgressEvent) => void>()

  const emit = (phase: LegacyImportPhase, completed: number | null = null, total: number | null = null): void => {
    const event: LegacyImportProgressEvent = Object.freeze({ phase, completed, total, at: Date.now() })
    for (const listener of [...listeners]) {
      try {
        listener(event)
      } catch {
        // 进度订阅坏了也不能影响导入
      }
    }
  }
  const progress: LegacyImportProgressPort = {
    subscribe(listener) {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
  }

  const unavailable = () => new Error('这份预览已失效，请重新选择旧版备份。')
  return {
    progress,
    async pickPreview(options = {}) {
      if (busy) throw unavailable()
      const signal = options.signal ?? new AbortController().signal
      if (signal.aborted) {
        emit('cancelled')
        throw cancelled()
      }
      if (current !== undefined) {
        const stale = current
        current = undefined
        void stale.close().catch(() => undefined)
      }
      const id = `legacy-${++revision}`
      busy = true
      let verified: VerifiedLegacyImport | undefined
      const releaseVerified = (): void => {
        const target = verified
        verified = undefined
        if (target !== undefined) void target.source.close().catch(() => undefined)
      }
      try {
        emit('reading')
        const selected = await raceAbort(deps.pick({ signal }), signal)
        if (selected === null) {
          emit('cancelled')
          return null
        }
        const checked = await verifyPickedLegacyBackup(selected, { report: emit })
        verified = checked
        emit('comparing')
        const prepared = deps.prepare(checked, { signal })
        let run: () => Promise<LegacyBackupImportResult>
        try {
          run = await raceAbort(prepared, signal)
        } catch (error) {
          void prepared.then(releaseVerified, releaseVerified)
          throw error
        }
        if (signal.aborted) {
          releaseVerified()
          throw cancelled()
        }
        current = { id, run, close: () => checked.source.close() }
        verified = undefined
        emit('prepared')
        const { counts, backupTime } = checked
        return { previewId: id, createdAt: backupTime.iso, sessions: counts.sessions, messages: counts.messages, attachments: counts.files }
      } catch (error) {
        releaseVerified()
        emit(wasLegacyImportCancelled(error) ? 'cancelled' : 'failed')
        throw error
      } finally {
        busy = false
      }
    },
    async merge(id) {
      if (busy || current?.id !== id) throw unavailable()
      const { run, close } = current
      current = undefined
      busy = true
      emit('committing')
      try {
        const result = await run()
        emit('done', result.added + result.merged + result.skipped, result.added + result.merged + result.skipped)
        return result
      } catch (error) {
        emit('failed')
        throw error
      } finally {
        void close().catch(() => undefined)
        busy = false
      }
    },
    discard(id) {
      if (current?.id === id) {
        const target = current
        current = undefined
        void target.close().catch(() => undefined)
      }
    },
  }
}