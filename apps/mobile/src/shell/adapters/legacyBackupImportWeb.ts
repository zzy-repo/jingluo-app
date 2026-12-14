/**
 * Web 侧旧版鲸落三件套备份（`b-YYYYMMDDTHHMMSSmmmZ.{manifest.json,zip,attachments.zip}`）手动导入适配器。
 *
 * 与 `legacyBackupImportNative.ts` 严格对称：
 *  1. 件数预检（2–3 个文件）→ 集合前缀预检（同一备份集 + 唯一清单）→ 先有界读取 `.manifest.json`（上限 4MiB）；
 *  2. 依据清单声明大小先判 200MiB 总预算与浏览器可用磁盘配额，拒绝先读爆内存后报错；
 *  3. 通过 `Blob.slice()` 按 4MiB 滚动分块读取归档字节，每块检查 `AbortSignal` 支持即时取消；
 *  4. 复用 `@jingluo/infrastructure/migration` 的 `bridge.prepareManualBackupMerge` 执行单事务合并与回读核验。
 */
import { bridge } from '@jingluo/infrastructure/migration'
import {
  createLegacyBackupImport,
  LEGACY_IMPORT_CANCELLED,
  LEGACY_MANUAL_MAX_BYTES,
  LEGACY_MANUAL_MAX_MANIFEST_BYTES,
  type LegacyBackupImportCapability,
  type PickedLegacyBackupFile,
} from './legacyBackupImport.js'

const MANIFEST_SUFFIX = '.manifest.json'
const ATTACHMENTS_SUFFIX = '.attachments.zip'
const ARCHIVE_SUFFIX = '.zip'
const WEB_ROLLING_CHUNK_BYTES = 4 * 1024 * 1024
const WEB_STREAM_IMPORT_THRESHOLD_BYTES = 16 * 1024 * 1024

export interface WebBrowserPickedFile {
  readonly name: string
  readonly size: number
  slice(start?: number, end?: number): { arrayBuffer(): Promise<ArrayBuffer> }
}

export type WebMultiFilePicker = (options: {
  readonly signal: AbortSignal
}) => Promise<readonly WebBrowserPickedFile[] | null>

const setIdOf = (name: string): string | null => {
  if (name.endsWith(MANIFEST_SUFFIX)) return name.slice(0, -MANIFEST_SUFFIX.length) || null
  if (name.endsWith(ATTACHMENTS_SUFFIX)) return name.slice(0, -ATTACHMENTS_SUFFIX.length) || null
  if (name.endsWith(ARCHIVE_SUFFIX)) return name.slice(0, -ARCHIVE_SUFFIX.length) || null
  return null
}

const throwIfAborted = (signal: AbortSignal): void => {
  if (signal.aborted) {
    throw new Error(LEGACY_IMPORT_CANCELLED)
  }
}

const readFileChunkedBounded = async (
  file: WebBrowserPickedFile,
  maxBytes: number,
  signal: AbortSignal,
): Promise<Uint8Array> => {
  if (file.size > maxBytes) {
    throw new Error('legacy-import-too-large')
  }
  const chunks: Uint8Array[] = []
  let total = 0
  for (let offset = 0; offset < file.size; offset += WEB_ROLLING_CHUNK_BYTES) {
    throwIfAborted(signal)
    const end = Math.min(file.size, offset + WEB_ROLLING_CHUNK_BYTES)
    const part = new Uint8Array(await file.slice(offset, end).arrayBuffer())
    total += part.byteLength
    if (total > maxBytes) {
      throw new Error('legacy-import-too-large')
    }
    chunks.push(part)
  }
  const merged = new Uint8Array(total)
  let pos = 0
  for (const chunk of chunks) {
    merged.set(chunk, pos)
    pos += chunk.byteLength
  }
  return merged
}

const parseManifestDeclaredSizes = (
  manifestBytes: Uint8Array,
  setId: string,
): ReadonlyMap<string, number> => {
  const map = new Map<string, number>()
  try {
    const raw = JSON.parse(new TextDecoder().decode(manifestBytes)) as Record<string, unknown>
    const archiveBytes = raw.archiveBytes ?? (raw.archive as { bytes?: unknown } | undefined)?.bytes
    const attachmentsBytes =
      raw.attachmentsBytes ?? (raw.attachments as { bytes?: unknown } | undefined)?.bytes
    if (typeof archiveBytes === 'number' && Number.isFinite(archiveBytes) && archiveBytes >= 0) {
      map.set(`${setId}${ARCHIVE_SUFFIX}`, archiveBytes)
    }
    if (typeof attachmentsBytes === 'number' && Number.isFinite(attachmentsBytes) && attachmentsBytes >= 0) {
      map.set(`${setId}${ATTACHMENTS_SUFFIX}`, attachmentsBytes)
    }
  } catch {
    // 交由下游 verifyPickedLegacyBackup 统一报清单格式错误
  }
  return map
}

const defaultBrowserMultiFilePicker: WebMultiFilePicker = ({ signal }) =>
  new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(new Error(LEGACY_IMPORT_CANCELLED))
      return
    }
    const doc = (globalThis as {
      document?: {
        createElement?: (tag: string) => {
          type: string
          multiple: boolean
          accept: string
          style: { display: string }
          files: ArrayLike<WebBrowserPickedFile> | null
          onchange: (() => void) | null
          oncancel: (() => void) | null
          click: () => void
          remove: () => void
        }
        body?: { appendChild: (node: unknown) => void }
      }
      window?: { addEventListener?: (t: string, fn: () => void, opts?: { once?: boolean }) => void }
    }).document

    if (!doc?.createElement || !doc.body) {
      reject(new Error('web-file-picker-unavailable'))
      return
    }

    const input = doc.createElement('input')
    input.type = 'file'
    input.multiple = true
    input.accept = '.json,.zip,application/json,application/zip'
    input.style.display = 'none'
    doc.body.appendChild(input)

    let settled = false
    const finish = (result: readonly WebBrowserPickedFile[] | null, err?: Error): void => {
      if (settled) return
      settled = true
      signal.removeEventListener('abort', onAbort)
      input.onchange = null
      input.oncancel = null
      input.remove()
      if (err) reject(err)
      else resolve(result)
    }

    const onAbort = (): void => finish(null, new Error(LEGACY_IMPORT_CANCELLED))
    signal.addEventListener('abort', onAbort, { once: true })

    input.onchange = () => {
      const list = input.files ? Array.from(input.files) : []
      finish(list.length === 0 ? null : list)
    }
    input.oncancel = () => finish(null)
    input.click()
  })

const readWebEstimatedFreeBytes = async (): Promise<number> => {
  const estimate = (
    globalThis as { navigator?: { storage?: { estimate?: () => Promise<{ quota?: number; usage?: number }> } } }
  ).navigator?.storage?.estimate
  if (typeof estimate !== 'function') return Number.NaN
  try {
    const { quota, usage } = await estimate()
    if (
      typeof quota === 'number' &&
      typeof usage === 'number' &&
      Number.isFinite(quota) &&
      Number.isFinite(usage) &&
      quota >= usage
    ) {
      return quota - usage
    }
    return Number.NaN
  } catch {
    return Number.NaN
  }
}

export const pickWebLegacyBackupFiles = async (options: {
  readonly signal: AbortSignal
  readonly pickFiles?: WebMultiFilePicker
}): Promise<readonly PickedLegacyBackupFile[] | null> => {
  const picker = options.pickFiles ?? defaultBrowserMultiFilePicker
  const picked = await picker({ signal: options.signal })
  if (picked === null || picked.length === 0) {
    return null
  }
  if (picked.length < 2 || picked.length > 3) {
    throw new Error('legacy-import-file-count')
  }
  throwIfAborted(options.signal)

  const seenNames = new Set<string>()
  let commonSetId: string | null = null
  let manifestFile: WebBrowserPickedFile | null = null

  for (const file of picked) {
    if (seenNames.has(file.name)) {
      throw new Error('legacy-import-duplicate-file')
    }
    seenNames.add(file.name)
    const id = setIdOf(file.name)
    if (id === null || (commonSetId !== null && commonSetId !== id)) {
      throw new Error('legacy-import-mismatched-set')
    }
    commonSetId = id
    if (file.name.endsWith(MANIFEST_SUFFIX)) {
      if (manifestFile !== null) throw new Error('legacy-import-multiple-manifests')
      manifestFile = file
    }
  }

  if (manifestFile === null || commonSetId === null) {
    throw new Error('legacy-import-missing-manifest')
  }

  const manifestBound = Math.min(LEGACY_MANUAL_MAX_BYTES, LEGACY_MANUAL_MAX_MANIFEST_BYTES)
  const manifestBytes = await readFileChunkedBounded(manifestFile, manifestBound, options.signal)
  const declaredSizes = parseManifestDeclaredSizes(manifestBytes, commonSetId)

  let remainingBudget = LEGACY_MANUAL_MAX_BYTES - manifestBytes.byteLength
  const output: PickedLegacyBackupFile[] = [{ name: manifestFile.name, bytes: manifestBytes }]

  for (const file of picked) {
    if (file.name === manifestFile.name) continue
    const expectedSize = declaredSizes.get(file.name) ?? file.size
    if (expectedSize > remainingBudget || file.size > remainingBudget) {
      throw new Error('legacy-import-too-large')
    }
    if (file.size > WEB_STREAM_IMPORT_THRESHOLD_BYTES) {
      let closed = false
      remainingBudget -= file.size
      output.push({
        name: file.name,
        sizeBytes: file.size,
        readRange: async (offset: number, length: number): Promise<Uint8Array | undefined> => {
          if (closed) return undefined
          throwIfAborted(options.signal)
          if (offset < 0 || length < 0 || offset > file.size) return undefined
          if (length === 0 || offset === file.size) return new Uint8Array(0)
          const end = Math.min(file.size, offset + length)
          return new Uint8Array(await file.slice(offset, end).arrayBuffer())
        },
        close: async (): Promise<void> => {
          closed = true
        },
      })
      continue
    }
    const bytes = await readFileChunkedBounded(file, remainingBudget, options.signal)
    remainingBudget -= bytes.byteLength
    output.push({ name: file.name, bytes })
  }

  return output
}

type ManualMergeInput = Parameters<typeof bridge.prepareManualBackupMerge>[0]

export const createWebLegacyBackupImport = (
  input: Omit<ManualMergeInput, 'source' | 'scopeId' | 'assertScope' | 'freeBytes'> & {
    readonly readScopeId: () => string
    readonly pickFiles?: WebMultiFilePicker
    readonly readFreeBytes?: () => Promise<number>
  },
): LegacyBackupImportCapability => {
  let selectedScope: string | undefined
  return createLegacyBackupImport({
    pick: async ({ signal }) => {
      selectedScope = input.readScopeId()
      return pickWebLegacyBackupFiles({
        signal,
        ...(input.pickFiles === undefined ? {} : { pickFiles: input.pickFiles }),
      })
    },
    prepare: async ({ source }) => {
      const scopeId = selectedScope
      if (scopeId === undefined || scopeId.length === 0) {
        throw new Error('legacy-import-scope-unavailable')
      }
      const assertScope = (): void => {
        if (input.readScopeId() !== scopeId) {
          throw new Error('legacy-import-scope-changed')
        }
      }
      assertScope()
      const merge = await bridge.prepareManualBackupMerge({
        ...input,
        source,
        scopeId,
        assertScope,
        freeBytes: input.readFreeBytes ?? readWebEstimatedFreeBytes,
      })
      return async () => {
        const { sessions } = await merge()
        return {
          added: sessions.inserted,
          merged: sessions.copied,
          skipped: sessions.reused + sessions.skippedTombstoned,
        }
      }
    },
  })
}
