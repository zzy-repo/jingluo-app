import { Platform, Share } from 'react-native'

import { createExpoDataManagementIo } from '../settings/dataManagementAdapter.js'

export type ArchiveDelivery = 'download' | 'shared' | 'cache'

export type DiagnosticTextDelivery =
  | { readonly ok: true; readonly status: 'download' | 'shared' | 'text-shared' }
  | { readonly ok: false; readonly status: 'canceled' | 'unavailable' | 'failed'; readonly reason?: string }

const REVOKE_DELAY_MS = 30_000
const OPFS_EXPORT_CLEANUP_DELAY_MS = 60_000
const OPFS_EXPORT_TMP_DIR = '.export-tmp'

interface OpfsExportWritable {
  write(chunk: Uint8Array): Promise<void>
  close(): Promise<void>
  abort?(): Promise<void>
}

interface OpfsExportFileHandle {
  createWritable(): Promise<OpfsExportWritable>
  getFile(): Promise<File>
}

interface OpfsExportDirHandle {
  getDirectoryHandle(name: string, options?: { create?: boolean }): Promise<OpfsExportDirHandle>
  getFileHandle(name: string, options?: { create?: boolean }): Promise<OpfsExportFileHandle>
  removeEntry(name: string): Promise<void>
}

const isMobileTouchBrowser = (): boolean => {
  const g = globalThis as {
    navigator?: { maxTouchPoints?: number; userAgent?: string }
    matchMedia?: (q: string) => { matches: boolean }
  }
  if (typeof g.matchMedia === 'function' && g.matchMedia('(pointer: coarse)').matches) {
    return true
  }
  return (g.navigator?.maxTouchPoints ?? 0) > 0 && /Mobile|Android|iPhone|iPad|MicroMessenger/i.test(g.navigator?.userAgent ?? '')
}

/**
 * 手机端内置 WebView（微信 / 抖音 / 旧版 iOS Safari）常静默丢弃 blob `<a download>`：
 * 若检测到触屏移动浏览器且支持 Web Share API Level 2 文件分享，优先拉起原生系统「存储到文件 / 分享」面板。
 */
const tryShareBlobOnMobileBrowser = async (
  source: Blob | Uint8Array,
  fileName: string,
  mimeType: string,
): Promise<'shared' | 'canceled' | 'unsupported'> => {
  if (!isMobileTouchBrowser() || typeof File !== 'function') {
    return 'unsupported'
  }
  const nav = (globalThis as {
    navigator?: {
      canShare?: (data: { files: File[] }) => boolean
      share?: (data: { files: File[]; title?: string }) => Promise<void>
    }
  }).navigator
  if (typeof nav?.canShare !== 'function' || typeof nav?.share !== 'function') {
    return 'unsupported'
  }
  try {
    let part: BlobPart
    if (source instanceof Uint8Array) {
      const copy = new Uint8Array(source.byteLength)
      copy.set(source)
      part = copy
    } else {
      part = source
    }
    const file = new File([part], fileName, { type: mimeType })
    if (!nav.canShare({ files: [file] })) {
      return 'unsupported'
    }
    await nav.share({ files: [file], title: fileName })
    return 'shared'
  } catch (error) {
    const name = (error as { name?: unknown } | null)?.name
    if (name === 'AbortError') {
      return 'canceled'
    }
    return 'unsupported'
  }
}

const triggerBrowserDownload = (blob: Blob, fileName: string): void => {
  const url = URL.createObjectURL(blob)
  const link = document.createElement('a')
  link.href = url
  link.download = fileName
  link.rel = 'noopener'
  link.style.display = 'none'
  document.body.appendChild(link)
  link.click()
  link.remove()
  const timer = setTimeout(() => {
    URL.revokeObjectURL(url)
  }, REVOKE_DELAY_MS)
  ;(timer as unknown as { unref?: () => void })?.unref?.()
}

const openOpfsExportTempDir = async (): Promise<OpfsExportDirHandle | null> => {
  try {
    const storage = (globalThis as { navigator?: { storage?: { getDirectory?: () => Promise<OpfsExportDirHandle> } } }).navigator?.storage
    if (typeof storage?.getDirectory !== 'function') {
      return null
    }
    const root = await storage.getDirectory()
    return await root.getDirectoryHandle(OPFS_EXPORT_TMP_DIR, { create: true })
  } catch {
    return null
  }
}

export const deliverArchiveZip = async (input: {
  readonly bytes: Uint8Array
  readonly fileName: string
}): Promise<ArchiveDelivery> => {
  if (Platform.OS === 'web') {
    const copy = new Uint8Array(input.bytes.byteLength)
    copy.set(input.bytes)
    const mobileShare = await tryShareBlobOnMobileBrowser(copy, input.fileName, 'application/zip')
    if (mobileShare === 'shared') {
      return 'shared'
    }
    const blob = new Blob([copy], { type: 'application/zip' })
    triggerBrowserDownload(blob, input.fileName)
    return 'download'
  }
  const { shared } = await createExpoDataManagementIo().saveZip(input)
  return shared ? 'shared' : 'cache'
}

export const deliverArchiveZipStream = async <T>(input: {
  readonly fileName: string
  readonly produce: (onChunk: (chunk: Uint8Array) => Promise<void>) => Promise<{ readonly empty: boolean; readonly value: T }>
}): Promise<{ readonly empty: boolean; readonly delivery?: ArchiveDelivery; readonly value: T }> => {
  if (Platform.OS === 'web') {
    const opfsExportDir = await openOpfsExportTempDir()
    if (opfsExportDir !== null) {
      const tmpName = `zip-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.zip`
      let writable: OpfsExportWritable | null = null
      try {
        const handle = await opfsExportDir.getFileHandle(tmpName, { create: true })
        writable = await handle.createWritable()
        const streamTarget = writable
        const produced = await input.produce(async (chunk) => {
          const slice = chunk.byteOffset === 0 && chunk.byteLength === chunk.buffer.byteLength
            ? chunk
            : chunk.slice()
          await streamTarget.write(slice)
        })
        if (produced.empty) {
          await writable.abort?.().catch(() => undefined)
          await opfsExportDir.removeEntry(tmpName).catch(() => undefined)
          return { empty: true, value: produced.value }
        }
        await writable.close()
        writable = null
        const diskBackedFile = await handle.getFile()
        const mobileShare = await tryShareBlobOnMobileBrowser(diskBackedFile, input.fileName, 'application/zip')
        if (mobileShare !== 'shared') {
          triggerBrowserDownload(diskBackedFile, input.fileName)
        }
        const cleanupTimer = setTimeout(() => {
          void opfsExportDir.removeEntry(tmpName).catch(() => undefined)
        }, OPFS_EXPORT_CLEANUP_DELAY_MS)
        ;(cleanupTimer as unknown as { unref?: () => void })?.unref?.()
        return {
          empty: false,
          delivery: mobileShare === 'shared' ? 'shared' : 'download',
          value: produced.value,
        }
      } catch {
        await writable?.abort?.().catch(() => undefined)
        await opfsExportDir.removeEntry(tmpName).catch(() => undefined)
        // OPFS 流式写失败时平滑退回内存 Blob 路径
      }
    }

    const parts: BlobPart[] = []
    const produced = await input.produce(async (chunk) => {
      const copy = new Uint8Array(chunk.byteLength)
      copy.set(chunk)
      parts.push(copy)
    })
    if (produced.empty) {
      return { empty: true, value: produced.value }
    }
    const blob = new Blob(parts, { type: 'application/zip' })
    const mobileShare = await tryShareBlobOnMobileBrowser(blob, input.fileName, 'application/zip')
    if (mobileShare === 'shared') {
      return { empty: false, delivery: 'shared', value: produced.value }
    }
    triggerBrowserDownload(blob, input.fileName)
    return { empty: false, delivery: 'download', value: produced.value }
  }

  const io = createExpoDataManagementIo()
  if (io.saveZipStream !== undefined) {
    const saved = await io.saveZipStream(input)
    if (saved.empty) {
      return { empty: true, value: saved.value }
    }
    return { empty: false, delivery: saved.shared ? 'shared' : 'cache', value: saved.value }
  }
  const chunks: Uint8Array[] = []
  let total = 0
  const produced = await input.produce(async (chunk) => {
    const copy = chunk.slice()
    chunks.push(copy)
    total += copy.byteLength
  })
  if (produced.empty) {
    return { empty: true, value: produced.value }
  }
  const bytes = new Uint8Array(total)
  let at = 0
  for (const part of chunks) {
    bytes.set(part, at)
    at += part.byteLength
  }
  const delivery = await deliverArchiveZip({ bytes, fileName: input.fileName })
  return { empty: false, delivery, value: produced.value }
}

export const deliverDiagnosticTextFile = async (input: {
  readonly content: string
  readonly fileName: string
  readonly dialogTitle?: string
}): Promise<DiagnosticTextDelivery> => {
  if (Platform.OS === 'web') {
    if (typeof Blob === 'undefined' || typeof URL === 'undefined' || typeof document === 'undefined') {
      return { ok: false, status: 'unavailable', reason: 'browser-download-unavailable' }
    }
    try {
      const encoded = new TextEncoder().encode(input.content)
      const mobileShare = await tryShareBlobOnMobileBrowser(encoded, input.fileName, 'text/plain;charset=utf-8')
      if (mobileShare === 'shared') {
        return { ok: true, status: 'shared' }
      }
      if (mobileShare === 'canceled') {
        return { ok: false, status: 'canceled' }
      }
      const blob = new Blob([input.content], { type: 'text/plain;charset=utf-8' })
      triggerBrowserDownload(blob, input.fileName)
      return { ok: true, status: 'download' }
    } catch (error) {
      return {
        ok: false,
        status: 'failed',
        reason: error instanceof Error ? error.message : String(error),
      }
    }
  }
  try {
    const io = createExpoDataManagementIo()
    const saved = io.saveText === undefined ? { shared: false } : await io.saveText(input)
    if (saved.shared) {
      return { ok: true, status: 'shared' }
    }
    const fallback = await Share.share({
      message: input.content,
      ...(input.dialogTitle === undefined ? {} : { title: input.dialogTitle }),
    })
    if (fallback.action === Share.dismissedAction) {
      return { ok: false, status: 'canceled' }
    }
    return { ok: true, status: 'text-shared' }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    if (/cancel/i.test(message)) {
      return { ok: false, status: 'canceled' }
    }
    return { ok: false, status: 'failed', reason: message }
  }
}
